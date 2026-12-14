# Backups and restore

Losing the server without a backup loses every vault: the map from real values to stand-ins, so
earlier replies can no longer be restored, plus users, keys and usage. `backup.sh` makes a daily
encrypted archive of what cannot be rebuilt:

- `data/vault/`: vaults, users, keys, usage, review queue
- `.env`: settings, including `CLOAK_VAULT_PASSPHRASE` (vaults cannot be opened without it)
- the Keycloak database, when that profile runs

Archives are encrypted to a GnuPG **public** key. The private key stays on your own computer (and a
second safe place), so the server and its backup folder hold nothing readable.

## One-time setup

On your computer (Git Bash has `gpg`):

```bash
gpg --batch --passphrase '' --quick-gen-key "Cloaky backups" ed25519 cert,sign 0
FPR=$(gpg --list-keys --with-colons "Cloaky backups" | awk -F: '/^fpr:/ {print $10; exit}')
gpg --batch --passphrase '' --quick-add-key "$FPR" cv25519 encr 0
gpg --armor --export "Cloaky backups" > cloak-backup.pub.asc
gpg --armor --export-secret-keys "Cloaky backups" > cloak-backup.SECRET.asc   # store offline, not in git
scp -i ~/.ssh/cloak_vm cloak-backup.pub.asc ubuntu@SERVER:/tmp/
```

On the server:

```bash
sudo install -m 644 /tmp/cloak-backup.pub.asc /etc/cloak-backup.pub.asc
sudo ~/cloak-superharness/deploy/oracle/backup.sh          # first run, prints "ok cloak-....gpg"
echo '15 3 * * * root /home/ubuntu/cloak-superharness/deploy/oracle/backup.sh >> /var/log/cloak-backup.log 2>&1' \
  | sudo tee /etc/cron.d/cloak-backup
```

## Off-site copy and restore test

From your computer, as often as you like (weekly at least):

```bash
scripts/pull-backup.sh ubuntu@SERVER ~/cloak-backups
```

It copies the newest archive, decrypts it in a temporary folder, checks the vault files and the
passphrase are there, deletes the decrypted copy, and warns when the newest backup is over a day old.

For an automatic second copy, install `rclone`, configure a bucket (for example OCI Object Storage),
and set `BACKUP_REMOTE=remote:bucket` in `/etc/cloak-backup.conf`.

## Restore

```bash
gpg --decrypt cloak-YYYYMMDD-HHMMSS.tar.gz.gpg | tar -xzf - -C /tmp/restore
cd ~/cloak-superharness/deploy/oracle && sudo docker compose stop cloak
sudo rsync -a --delete /tmp/restore/vault/ data/vault/
sudo cp /tmp/restore/env .env            # only on a new server
sudo docker compose up -d cloak
```

On a new server, check out the commit in `/tmp/restore/commit` first, then run `setup.sh`.

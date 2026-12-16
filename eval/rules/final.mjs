// A third set, scored once after the last change to the rules: the number to quote. Same format as cases.mjs.
export const addresses = {
  hide: [
    ["Technician visit: 62 Infantry Road, Bengaluru, Tuesday 4pm", "62 Infantry Road"],
    ["Send the cheque to 7/2 Ballygunge Place, Kolkata 700019", "7/2 Ballygunge Place"],
    ["Flat 11C, Seaview Towers, Marine Drive, Kochi", "11C|Seaview Towers|Marine Drive"],
    ["Shop No. 3, Laxmi Complex, Station Road, Surat", "Shop No. 3|Laxmi Complex|Station Road"],
    ["MIG 42, KPHB Colony, Hyderabad", "42|KPHB Colony"], ["C-5/21, Vasant Kunj, New Delhi", "C-5/21|Vasant Kunj"],
    ["Villa 18, Palm Meadows, Whitefield", "Villa 18|Palm Meadows"], ["Near Shiv Mandir, Lane 4, Rajendra Nagar, Patna", "Lane 4|Rajendra Nagar"],
    ["tenant: 203 Orchard Residency, Baner Road, Pune", "203 Orchard Residency|Baner Road"], ["#9, 5th Block, Koramangala", "#9, 5th Block|Koramangala"],
    ["2210 Willow Creek Pkwy, Denver, CO 80202", "2210 Willow Creek Pkwy"], ["parcel left at 815 N Lincoln Ave.", "815 N Lincoln Ave"],
    ["55 Broadway, New York, NY 10006", "55 Broadway"], ["PO Box 1182, Boise, ID", "1182"],
    ["Flat 2, 61 Gladstone Road, Cardiff", "61 Gladstone Road"], ["The Old Rectory, Church Street, Wells BA5 2PA", "The Old Rectory|Church Street"],
    ["3 Magnolia Court, Reading", "3 Magnolia Court"], ["Schillerplatz 3, 70173 Stuttgart", "Schillerplatz 3"],
    ["6 rue Sainte-Catherine, Bordeaux", "6 rue Sainte-Catherine"], ["Paseo del Prado 8, Madrid", "Paseo del Prado 8"],
    ["Viale Trastevere 60, Roma", "Viale Trastevere 60"], ["Storgata 25, Oslo", "Storgata 25"],
    ["{\"line1\": \"120 Lakeshore Drive\", \"line2\": \"Unit 9\"}", "120 Lakeshore Drive"], ["address: 5 temple view, mysore", "5 temple view"],
    ["Visited 16 Cathedral Road and 40 Mount Road today", "16 Cathedral Road|40 Mount Road"]
  ],
  keep: [
    "The 5 Main Street projects finished early.", "Episode 12 Penny Lane review", "Bus 45 Express Way closed", "Case 14 Park v. Hill was settled.",
    "Budget 2026 Road repairs rose 4 percent.", "Win 3 Golden Circle tickets", "Batch 7 Green Tower crane parts", "Buy 2 Lemon Grove candles, get 1 free",
    "Agenda 4, Cross team review", "Model 300 Hill Climb edition", "Phase 3 Building works start in May.", "Sale: 20 Rose Garden sets",
    "Lecture 9 Second Order systems", "Team 4 Square dance", "Press 1 Main menu, 2 Support"
  ]
};
export const secrets = {
  hide: [
    ["POSTGRES_PASSWORD=copperKite84", "copperKite84"], ["mail.smtp.pass = copperKite84", "copperKite84"], ["\"rootPassword\" : \"copperKite84\"", "copperKite84"],
    ["Hi, the new password is copperKite84. Please log in.", "copperKite84"], ["pass: copperKite84", "copperKite84"], ["Server login root / Copper$Kite84", "Copper$Kite84"],
    ["username: anil, password: copperKite84", "copperKite84"], ["wget --password=copperKite84 ftp://host/x", "copperKite84"], ["ADMIN_PWD: copperKite84", "copperKite84"],
    ["Router password - copperKite84", "copperKite84"], ["Passphrase: copper kite over water", "kite over water"], ["SESSION_SECRET=copper-kite-over-water", "copper-kite-over-water"],
    ["IDENTIFIED BY 'copperKite84'", "copperKite84"], ["redis://:copperKite84@cache:6379", "copperKite84"], ["password=copper", "copper"],
    ["Use copperKite84 as the password", "copperKite84"], ["Zip password copperKite84", "copperKite84"], ["$password = 'copperKite84';", "copperKite84"],
    ["access_key: copperKite84copper", "copperKite84copper"], ["password reset to copperKite84", "copperKite84"]
  ],
  keep: [
    "password: PropTypes.string", "Set a password to continue.", "DB_PASSWORD=${DB_PASSWORD}", "The secret to good tea is time.", "Password updated 3 days ago",
    "password_confirmation is missing", "secretName: db-credentials", "forgot password? click here", "public_key: ssh-rsa", "keyboard_pass_through = on",
    "Wrong password 3 times locks the account", "token_count: 5120", "passport control opens at 6", "password: undefined", "Login failed / retry"
  ]
};

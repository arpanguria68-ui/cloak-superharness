// Made-up examples for the built-in rules alone (no model): street addresses and passwords in text nobody typed,
// such as files, command output and notes columns. Written before the rules.
// hide: [text, what must not stay visible (parts split by |)]; keep: text that must come out unchanged.
export const addresses = {
  hide: [
    ["Courier note: leave at 48 Rosewood Avenue if nobody answers.", "48 Rosewood Avenue"],
    ["customer moved to 9/14 Nehru Marg last week", "9/14 Nehru Marg"],
    ["Flat No. 7B, Silver Oak Residency, Linking Road, Mumbai 400050", "7B|Silver Oak Residency|Linking Road"],
    ["Door No 12-3-45, Gandhi Nagar, Vijayawada", "12-3-45|Gandhi Nagar"],
    ["#114, 2nd Main, HSR Layout, Bengaluru", "114, 2nd Main|HSR Layout"],
    ["Plot No. 56, Phase 2, Jubilee Hills, Hyderabad", "Plot No. 56|Phase 2"],
    ["B-204, Lotus Apartments, Sector 45, Noida", "B-204|Lotus Apartments|Sector 45"],
    ["House 31, Sector 8-C, Chandigarh", "House 31|Sector 8-C"],
    ["She rents Apt 5C, 310 W 72nd Street, New York, NY 10023", "5C|310 W 72nd Street"],
    ["1600 Maple Ridge Dr, Austin, TX 78704", "1600 Maple Ridge Dr"],
    ["Our tenant at 77 Elm St. reported a leak.", "77 Elm St"],
    ["Suite 400, 1200 Harbor Blvd, Oakland, CA", "1200 Harbor Blvd"],
    ["12 Kingfisher Close, Bristol BS8 1TH", "12 Kingfisher Close"],
    ["Flat 3, 18 Albert Road, Leeds", "18 Albert Road"],
    ["5 Wattle Crescent, Newtown NSW 2042", "5 Wattle Crescent"],
    ["Lieferung an: Bergstr. 7a, 80331 München", "Bergstr. 7a"],
    ["Wohnhaft in der Goethestraße 23 in Leipzig", "Goethestraße 23"],
    ["Livraison au 27 bis, rue des Lilas, 69003 Lyon", "rue des Lilas"],
    ["Domicile : 8 avenue Victor Hugo, 31000 Toulouse", "8 avenue Victor Hugo"],
    ["Vive en Calle de Alcalá 142, Madrid", "Calle de Alcalá 142"],
    ["Entrega: Rua das Flores, 85, São Paulo", "Rua das Flores, 85"],
    ["Consegnare in Via Garibaldi 19, Bologna", "Via Garibaldi 19"],
    ["Bezorgen op Prinsengracht 263, Amsterdam", "Prinsengracht 263"],
    ["{\"name\":\"A\",\"address\":\"22 Palm Grove Lane, Pune\",\"total\":410}", "22 Palm Grove Lane"],
    ["id,street,city\n1,63 Temple Street,Chennai\n2,8 Harbour View Road,Goa", "63 Temple Street|8 Harbour View Road"],
    ["Home address: Old Mill House, near the church, Didsbury 4", "Old Mill House"],
    ["Ship to:\nArjun Rao\n15 Cunningham Road\nBengaluru 560052", "15 Cunningham Road"],
    ["delivery address: 41 palm beach road, navi mumbai", "41 palm beach road"],
    ["P.O. Box 4417, Nairobi", "4417"],
    ["Meet the owner at 90 Feet Road, Dharavi, shop 12", "90 Feet Road"]
  ],
  keep: [
    "In 2024 Wall Street had a strong year.", "We ranked in the top 5 High Street banks.", "Upload the 3 Google Drive files first.",
    "The 2 Supreme Court rulings were cited.", "Turn left after 2 blocks and follow the road.", "It is a 4 lane road with a 6 lane highway nearby.",
    "Section 5 explains the Way forward.", "Add 2 cups of flour and 1 Place the bowl aside.", "Unit 5 tests failed in Block 3.",
    "Flat 30% off on all orders, flat 500 cashback.", "Room 302 is booked from 2 to 4 Main agenda items.", "The road map has 12 items for the street team.",
    "Error at line 14 in Lake.ts", "address: 0x7fff5fbff8c0", "Address = 10.0.0.4:8080", "MAC address 00:1A:2B:3C:4D:5E is listed.",
    "const address = user.address1 ?? form.address2;", "We finished 3 First Place projects.", "Release 14 Lake integration notes",
    "The address of the 2nd argument must be aligned.", "Sort by street, then by house number.", "Sector 7 revenue grew by 12 percent.",
    "Phase 2 starts after Phase 1 ends.", "Wall Street and Fleet Street are famous.", "Version 12 Cross platform build",
    "Order 1250 Blue Cross masks", "Apply 4 Market Close adjustments", "At 5 Main topics we stop.", "Step 3: Drive to the office.",
    "Chapter 21 The Long Road Home is the best one.", "Via Flight 202 to Delhi", "Block 4 of the table holds totals.", "He scored 45 in the 2nd Test at Eden Gardens.",
    "Floor 2 of the server room needs cleaning", "email address: use the one on file 2 days ago", "Processed 500 Street View images."
  ]
};
export const secrets = {
  hide: [
    ["APP_DB_PASSWORD=harbour-Lamp-71", "harbour-Lamp-71"], ["REDIS_PASS=lampPost883", "lampPost883"], ["dbPassword = \"quietRiver55\"", "quietRiver55"],
    ["spring.datasource.password=quietRiver55", "quietRiver55"], ["  smtp_password: quietRiver55", "quietRiver55"], ["\"adminPassword\": \"Quiet!River\"", "Quiet!River"],
    ["DJANGO_SECRET_KEY='example-long-secret-value'", "example-long-secret-value"], ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
    ["the password is quietRiver55", "quietRiver55"], ["New password: quietRiver55.", "quietRiver55"], ["Password was changed to Quiet#River9", "Quiet#River9"],
    ["password is \"sunflower\"", "sunflower"], ["guest wifi password: lamppost", "lamppost"], ["passphrase = \"blue kettle by the river\"", "kettle by the river"],
    ["curl -u admin:quietRiver55 https://api.example.com", "quietRiver55"], ["login: priya / Quiet#River9", "Quiet#River9"], ["credentials admin:Quiet#River9", "Quiet#River9"],
    ["Passcode is quiet-river-55", "quiet-river-55"], ["set PGPASSWORD=quietRiver55 && psql", "quietRiver55"], ["pwd=quietRiver55;Server=db", "quietRiver55"],
    ["<add key=\"SmtpPassword\" value=\"quietRiver55\" />", "quietRiver55"], ["sshpass -p 'quietRiver55' ssh host", "quietRiver55"], ["webhook_secret: example_secret_value_1", "example_secret_value_1"],
    ["TELEGRAM_BOT_TOKEN=123456:EXAMPLEtokenEXAMPLEtoken12", "EXAMPLEtokenEXAMPLEtoken12"], ["Password for the portal is quietRiver55", "quietRiver55"]
  ],
  keep: [
    "interface Login { username: string; password: string; }", "const dbPassword = process.env.DB_PASSWORD;", "password = os.environ[\"DB_PASSWORD\"]",
    "newPassword: z.string().min(8)", "password: req.body.password,", "The password is required.", "Your password is case-sensitive.",
    "password must be at least 12 characters", "Password reset link sent", "if (password === confirmPassword) return;", "export DB_PASSWORD=$SECRET_DB",
    "password: ${{ secrets.DB_PASSWORD }}", "password: <your-password>", "\"password\": \"Enter your password\"", "hashPassword(user, salt)",
    "password_min_length: 12", "The login page / signup page share a layout.", "passwordField.focus()", "first_pass: completed", "test_pass = results.passed",
    "bypass=enabled", "secret santa is on Friday", "max_tokens: 100000", "credentials: include", "The password manager is called Vault.", "def check(password: str, token: str) -> bool:",
    "password varchar(255) NOT NULL", "showPassword: boolean", "Tokens used: 120345", "password: null"
  ]
};

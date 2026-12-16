// A second set, written after the rules and scored before any change made because of it. Same format as cases.mjs.
export const addresses = {
  hide: [
    ["Pickup from 23/1 Brigade Road, Bengaluru at noon", "23/1 Brigade Road"],
    ["The flat at A-12, Green Park Extension, New Delhi 110016 is vacant", "A-12|Green Park Extension"],
    ["No. 8, 3rd Cross Street, Adyar, Chennai", "3rd Cross Street"],
    ["C/o R. Iyer, 17 Besant Nagar 2nd Avenue, Chennai 600090", "Besant Nagar"],
    ["Survey No. 45/2, Hinjewadi Phase 1, Pune", "45/2|Hinjewadi Phase 1"],
    ["H. No. 214, Ward 6, Village Rampur, Dist. Karnal", "214|Village Rampur"],
    ["Bldg 4, Flat 1203, Hiranandani Gardens, Powai", "1203|Hiranandani Gardens"],
    ["patient resides at 56 mg road, kochi", "56 mg road"],
    ["Office: 3rd Floor, Orchid Towers, Residency Road, Bengaluru", "Orchid Towers|Residency Road"],
    ["GATE 2, 88 SHIVAJI NAGAR, PUNE", "88 SHIVAJI NAGAR"],
    ["4021 Cedar Springs Rd Apt 12, Dallas TX", "4021 Cedar Springs Rd|Apt 12"],
    ["9 Old Mill Ln\nAsheville, NC 28801", "9 Old Mill Ln"],
    ["He lives on 1450 SW 3rd Ave in Portland.", "1450 SW 3rd Ave"],
    ["The Cottage, 2 Church Lane, Little Barford", "2 Church Lane"],
    ["34A Station Approach, Guildford GU1 4UT", "34A Station Approach"],
    ["Unit 6, 102 Queen Street, Auckland", "102 Queen Street"],
    ["Lindenallee 44, 45127 Essen", "Lindenallee 44"],
    ["Am Markt 5, 28195 Bremen", "Am Markt 5"],
    ["14 place de la République, Paris", "14 place de la République"],
    ["Avenida Libertador 2450, Buenos Aires", "Avenida Libertador 2450"],
    ["Corso Buenos Aires 33, Milano", "Corso Buenos Aires 33"],
    ["ul. Marszałkowska 10, Warszawa", "Marszałkowska 10"],
    ["Drottninggatan 12, Stockholm", "Drottninggatan 12"],
    ["| Meera | 19 Lavelle Road | paid |", "19 Lavelle Road"],
    ["addr=31%20Park%20Street&city=Kolkata", "31%20Park%20Street"]
  ],
  keep: [
    "We shipped 12 Street Fighter posters.", "The 10 Best Road Trips in India", "There are 3 Garden Court suites left.", "Ticket 4821 Main menu is broken",
    "See figure 3, Second Street View layer.", "Windows 11 Home Place settings", "Top 20 Hill climbs", "Invoice 22 Cross check needed",
    "2 Way sync and 3 Way match", "Run 5 Circle CI jobs", "It took 30 minutes to reach MG Road.", "The 1984 Abbey Road sessions",
    "Grade 8 Park visit on Friday", "Sprint 14 Road map", "const street = 'Main Street';", "The flat fee is 500, Sunrise Plan included.",
    "Room 12, Building services are down", "Level 3 Support Place holder text", "Highway 61 Revisited", "Table 4, Main results"
  ]
};
export const secrets = {
  hide: [
    ["FTP_PASSWORD='orangeBoat19'", "orangeBoat19"], ["spring.mail.password: orangeBoat19", "orangeBoat19"], ["\"db_pass\":\"orangeBoat19\"", "orangeBoat19"],
    ["your temporary password is orangeBoat19, change it", "orangeBoat19"], ["pw: orangeBoat19", "orangeBoat19"], ["User: ravi Password: orangeBoat19", "orangeBoat19"],
    ["The wifi key is orangeBoat19", "orangeBoat19"], ["<password>orangeBoat19</password>", "orangeBoat19"], ["mysql -u root -porangeBoat19 shop", "orangeBoat19"],
    ["Password\norangeBoat19", "orangeBoat19"], ["--password orangeBoat19", "orangeBoat19"], ["JWT_SECRET=orange-boat-river", "orange-boat-river"],
    ["client_secret: example.orange_boat_19", "example.orange_boat_19"], ["PIN: 4821", "4821"], ["passwort: orangeBoat19", "orangeBoat19"],
    ["contraseña: orangeBoat19", "orangeBoat19"], ["password => 'orangeBoat19'", "orangeBoat19"], ["| admin | orangeBoat19! | password |", "orangeBoat19!"],
    ["Old password orangeBoat19 no longer works", "orangeBoat19"], ["ENCRYPTION_KEY=orangeBoat19orangeBoat19", "orangeBoat19orangeBoat19"]
  ],
  keep: [
    "Password strength: strong", "password_hash = bcrypt.hash(pw)", "PASSWORD_FILE=/run/secrets/db", "The password field accepts 64 characters.",
    "type=\"password\" name=\"password\"", "password: getenv('DB_PASS')", "Passwords expire after 90 days", "secret: true", "password == other.password",
    "api_key: Optional[str] = None", "password policy: medium", "self.password = password", "let password: String", "Password (8+ characters)", "login: 2024-11-03 / 14:22"
  ]
};

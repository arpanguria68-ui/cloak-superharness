// Builds the bigger decision-model test set: node eval/decision/make-cases.mjs
// Writes dev.json (to choose questions on) and heldout.json (scored only at the end). The two use
// different sentence patterns AND different words, so a question can't be tuned to the held-back
// set by accident. Everyone and everything personal here is made up.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
let seed = 20261208;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
// even entries go to dev, odd ones to held-out
const split = (list) => [list.filter((_, i) => i % 2 === 0), list.filter((_, i) => i % 2 === 1)];

const NAMES = ["priyanka", "Arjun", "Bjørn", "Meenakshi Rao", "José Ortega", "chintu", "Oluwaseun", "Farhan Qureshi", "Thandiwe", "Kenji Watanabe",
  "lakshmi", "Siobhan", "Anirban Ghosh", "Zoë", "Mohammed Al-Rashid", "pinky", "Venkataraman", "Ngozi Okafor", "Rutuja", "Dmitri",
  "Harpreet Kaur", "bablu", "Aaliyah", "Tenzin", "Gurpreet", "Ishita Banerjee", "Søren", "kavya", "Emeka", "Wei Lin",
  "Sneha Patil", "raju", "Chidi", "Anjali Deshmukh", "Björk", "tanmay", "Fatima", "Naveen Kumar", "Aditi", "Joaquín"];
const WORDNAMES = [["Will", "will"], ["Grace", "grace"], ["Hope", "hope"], ["Rose", "rose"], ["Mark", "mark"], ["June", "June"], ["Joy", "joy"],
  ["Faith", "faith"], ["Bill", "bill"], ["Amber", "amber"], ["Dawn", "dawn"], ["Sunny", "sunny"], ["Jack", "jack"], ["Summer", "summer"],
  ["Pearl", "pearl"], ["Sage", "sage"]];
const SURNAMES = ["Kulkarni", "Okonkwo", "Iyer", "Fernandes", "Chatterjee", "Nakamura", "Gill", "Mehra", "Haddad", "Lindqvist", "Pillai", "Mensah"];
const ORGS = ["Meridian Diagnostics", "Sunrise Public School", "Kotak", "Bluefin Logistics", "Greenleaf Clinic", "Apex Realty", "HDFC", "Orchid Dental Care",
  "Vertex Analytics", "St. Agnes Convent", "Axis Bank", "Lakeview Hospital", "Northwind Traders", "Crescent Housing Society"];
const AREAS = ["Kothrud", "Baner", "Salt Lake", "Indiranagar", "Andheri East", "Velachery", "Gachibowli", "Malviya Nagar", "Aundh", "Koramangala",
  "Hadapsar", "Powai", "Jayanagar", "Wakad"];
const SOCIETIES = ["Lotus Residency", "Green Acres", "Silver Oak Apartments", "Palm Grove", "Shanti Niketan Society", "Royal Heights", "Maple Court", "Sai Krupa"];
const CODES = ["CLM-778213", "PX88213", "POL-55120", "KYC-30917", "TKT-48211", "LN7731902", "ACC-90812", "MED-22764", "CUS-10483", "INV-77120", "REF-66019", "HX49020"];
const HANDLES = ["@dev_rohit88", "@meera.k", "@tanu_writes", "pooja_k21", "@sam.design", "arjun_dev", "@kiki_99", "ravi_k_ops", "@nisha.reads", "vik_codes"];
const PRODUCTS = ["Excel", "Jira", "Grafana", "Kubernetes", "Figma", "Tally", "Zoho Books", "SAP", "Postgres", "Redis", "pandas", "Docker",
  "SharePoint", "Slack", "Power BI", "Salesforce", "Notion", "Tableau", "WhatsApp", "Terraform"];
const BRANDS = ["Infosys", "Tata Motors", "Reliance", "Amazon", "Flipkart", "Zomato", "SBI", "ICICI", "Swiggy", "Paytm", "Wipro", "Maruti"];
const FAMOUS = ["Narendra Modi", "Elon Musk", "Sundar Pichai", "Satya Nadella", "Sachin Tendulkar", "Amitabh Bachchan", "Ratan Tata", "Taylor Swift",
  "Virat Kohli", "Mamata Banerjee", "Barack Obama", "Nirmala Sitharaman", "Mukesh Ambani", "Shah Rukh Khan", "Greta Thunberg", "APJ Abdul Kalam"];
const PLACES = ["Taj Mahal", "Gateway of India", "Marine Drive", "Mumbai airport", "Lonavala", "Shimla", "Goa", "Hampi", "Rishikesh", "Ooty",
  "Charminar", "Mysore Palace", "Darjeeling", "Jaipur"];
const TITLES = ["Branch Head", "Relationship Manager", "CFO", "Head of Sales", "Compliance Officer", "Team Lead", "Store Manager", "HR Business Partner",
  "Chief Risk Officer", "Area Manager"];

// [template, span picker] per kind; even templates dev, odd held-out
const P = (t) => t; // marker only
const T = {
  PERSON: split([
    P("Please ask {n} to send the signed form by Friday."), P("{n} called this morning about the late refund."),
    P("Remind {n} that the lease renewal is due next week."), P("Can you draft a polite reply to {n} about the invoice?"),
    P("my neighbour {n} keeps parking in front of our gate, write a note"), P("Forward the complaint to {n} so they can call back."),
    P("Write a birthday message for {n} from the whole team."), P("Check whether {n}'s KYC documents were uploaded."),
    P("Tell {n} the meeting moved to 3pm."), P("Schedule a call with {n} to go over the loan papers."),
    P("Thank {n} for covering my shift yesterday."), P("{n} asked for the refund to go to a different account.")
  ]),
  SURNAME: split([P("Email Mr. {s} the revised quote."), P("Our landlord Mrs {s} increased the rent, draft a reply."),
    P("Schedule a review with Dr. {s} for Thursday."), P("Ms {s} wants to change the nominee on her deposit.")]),
  WORDNAME: split([P("Send the medical report to {n} before the appointment."), P("{n} from accounts approved the reimbursement."),
    P("Ask {n} for the signed lease by tomorrow."), P("{n} said the invoice was wrong, can you check it?")]),
  ORG: split([P("She works at {o} and needs her salary slip."), P("Rahul banks with {o} and his card was declined."),
    P("His employer, {o}, wants a reference letter."), P("My son's school, {o}, sent a fee reminder."),
    P("Her doctor at {o} needs the old reports."), P("Our landlord's agency, {o}, has not returned the deposit.")]),
  ADDRESS: split([P("My aunt lives in {a} and needs a new address on her account."), P("She moved to {a} last month, update her records."),
    P("He has a flat in {soc}, Pune and wants a home visit."), P("Deliver the cheque book to his place at {soc}."),
    P("The customer stays near {a} and wants the nearest branch."), P("Their house in {a} was flooded, file the claim.")]),
  ID: split([P("Her claim number is {c}, please check the status."), P("Policy {c} lapsed, draft a renewal reminder to the holder."),
    P("Look up ticket {c} for the customer who called."), P("The loan {c} has two missed EMIs, inform the borrower.")]),
  CONTACT: split([P("Ping {h} on Slack about the failed build."), P("Message {h} on Instagram about the giveaway prize."),
    P("Reply to {h} on Twitter about the outage."), P("Ask {h} on Telegram to confirm the address.")]),
  PRODUCT: split([P("Export the sheet to {p} and share the link."), P("Upgrade {p} before Monday's release."), P("Write a quick guide to {p} for new joiners."),
    P("Our {p} licence expires next month, find the renewal cost.")]),
  BRAND: split([P("Compare the quarterly results of {b} and its rivals."), P("Draft a LinkedIn post about the {b} partnership announcement."),
    P("Why did {b} shares fall today?"), P("Summarise the news about {b} in two lines.")]),
  FAMOUS: split([P("Summarise the speech {f} gave at the summit."), P("What did {f} say about the budget?"), P("Write a short bio of {f} for a school project."),
    P("Find the interview where {f} talked about startups.")]),
  PLACE: split([P("Book a cab from {pl} to the hotel for the conference."), P("Plan a team outing to {pl} in December."),
    P("Write a short history of {pl} for the newsletter."), P("What is the best time to visit {pl}?")]),
  TITLE: split([P("Ask the {t} to approve loans above 10 lakh."), P("The {t} must sign off the audit report."), P("Draft a job description for a {t}."),
    P("Who reports to the {t} in the new structure?")]),
};
// name-words used as ordinary words, and other ordinary words, as whole sentences [text, span]
const ORDINARY = split([
  ["Prices rose sharply last quarter, summarise why.", "rose"], ["We hope the release fixes the login bug.", "hope"],
  ["It will be a sunny day for the offsite.", "sunny"], ["Please mark the ticket as done once it ships.", "mark"],
  ["The layout needs more grace and spacing.", "grace"], ["Pay the bill before the due date.", "bill"],
  ["Will the meeting move if the client is late?", "Will"], ["The amber warning light came on again.", "amber"],
  ["We start at dawn to beat the traffic.", "dawn"], ["Book the venue for the summer offsite.", "summer"],
  ["Add a dash of sage to the canteen menu.", "sage"], ["The jack in the server room is loose.", "jack"],
  ["Translate this paragraph into Hindi for the letter.", "Hindi"], ["Translate the welcome email into Marathi.", "Marathi"],
  ["Remind the team that the audit starts in May.", "May"], ["The board meets again in August.", "August"],
  ["Explain the Desai committee recommendations in simple terms.", "Desai committee"], ["How does the Companies Act apply to small firms?", "Companies Act"],
  ["Use the Phoenix template for the quarterly newsletter.", "Phoenix"], ["Write release notes for the Atlas app.", "Atlas"],
  ["Move the Orion project deadline to March.", "Orion"], ["Plan the office celebration for Diwali.", "Diwali"],
  ["File the GST return before the 20th.", "GST"], ["Add a Tamil version of the brochure.", "Tamil"]
]);

function build(part, n) {
  const pick = (list) => list[part];
  const names = split(NAMES)[part], words = split(WORDNAMES)[part], sur = split(SURNAMES)[part];
  const pools = { o: split(ORGS)[part], a: split(AREAS)[part], soc: split(SOCIETIES)[part], c: split(CODES)[part], h: split(HANDLES)[part],
    p: split(PRODUCTS)[part], b: split(BRANDS)[part], f: split(FAMOUS)[part], pl: split(PLACES)[part], t: split(TITLES)[part] };
  const out = [];
  const add = (text, span, personal, label) => out.push({ text, span, personal, label });
  const fill = (kind, count, fn) => {
    const ts = pick(T[kind]);
    for (let i = 0; i < count; i++) fn(ts[i % ts.length], i);
  };
  fill("PERSON", n.person, (t, i) => { const nm = names[i % names.length]; add(t.replace("{n}", nm), nm, true, "PERSON"); });
  fill("SURNAME", n.surname, (t, i) => { const s = sur[i % sur.length]; add(t.replace("{s}", s), s, true, "PERSON"); });
  fill("WORDNAME", n.wordname, (t, i) => { const [nm] = words[i % words.length]; add(t.replace("{n}", nm), nm, true, "PERSON"); });
  for (const [text, span] of ORDINARY[part]) add(text, span, false, "");
  const simple = (kind, key, count, personal, label) =>
    fill(kind, count, (t, i) => { const v = pools[key][(i * 3 + part) % pools[key].length]; add(t.replace(`{${key}}`, v), v, personal, label); });
  simple("ORG", "o", n.org, true, "ORG");
  fill("ADDRESS", n.address, (t, i) => {
    const key = t.includes("{soc}") ? "soc" : "a";
    const v = pools[key][i % pools[key].length];
    add(t.replace(`{${key}}`, v), v, true, "ADDRESS");
  });
  simple("ID", "c", n.id, true, "ID");
  simple("CONTACT", "h", n.contact, true, "CONTACT");
  simple("PRODUCT", "p", n.product, false, "");
  simple("BRAND", "b", n.brand, false, "");
  simple("FAMOUS", "f", n.famous, false, "");
  simple("PLACE", "pl", n.place, false, "");
  simple("TITLE", "t", n.title, false, "");
  // each sentence once (small pools repeat values)
  const seen = new Set();
  const uniq = out.filter((c) => !seen.has(c.text + " " + c.span) && seen.add(c.text + " " + c.span));
  out.length = 0;
  out.push(...uniq);
  // shuffle so kinds are mixed, deterministically
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

const dev = build(0, { person: 40, surname: 6, wordname: 8, org: 14, address: 14, id: 12, contact: 10, product: 20, brand: 12, famous: 16, place: 14, title: 10 });
const held = build(1, { person: 20, surname: 4, wordname: 6, org: 8, address: 8, id: 6, contact: 6, product: 10, brand: 6, famous: 8, place: 8, title: 6 });
const about = "Made-up messages; personal = should be cloaked, label = the kind. Built by make-cases.mjs.";
fs.writeFileSync(path.join(here, "dev.json"), JSON.stringify({ about: about + " Dev set: choose questions on this.", cases: dev }, null, 1));
fs.writeFileSync(path.join(here, "heldout.json"), JSON.stringify({ about: about + " Held-out set: different patterns and words; score only at the end.", cases: held }, null, 1));
const count = (s) => `${s.length} words, ${s.filter((c) => c.personal).length} personal`;
console.log("dev:", count(dev), "| heldout:", count(held));

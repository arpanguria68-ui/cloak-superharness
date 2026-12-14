# Cloaky rules

Your own rules for Cloaky. Point Cloaky at this file with `CLOAK_RULES_FILE=examples/cloak-rules.md`
(or `cloak-chat --rules examples/cloak-rules.md`) and restart it. Only the four headings below are
read; everything else, like this paragraph, is ignored.

## Hide

Always replaced with consistent fakes before anything is sent, and put back in replies. One per
line. Add a type in brackets for a fitting fake: name, company, address, city, email, phone, id.
Write a pattern between slashes.

- Project Falcon
- Acme Holdings (company)
- Meera Iyer (name)
- /EMP-\d{5}/ (id)

## Keep

Words the local models should never hide, such as your own product names. The built-in rules
(emails, phone numbers, IDs...) still apply to them.

- Northwind
- Cloaky

## Block

Requests that contain any of these are refused and never sent.

- internal only
- /DO NOT SHARE/

## Guidance

<!-- Everything in this section goes to the local text and decision models with every check: keep it to a few sentences. -->

Village names in our data are home addresses.
Ticket numbers like TKT-1234 belong to one customer.

"""Asks Cactus Needle 3 the same question Swaparang asks its decision model, on cases.json.
python bench-needle.py cases.json > needle.json   (needs: pip install cactus-compute)
Needle only calls tools, so the six options are one tool with a fixed choice."""
import json
import sys
import time
from typing import Literal

import cactus

CATEGORY = Literal[
    "private_person_name",
    "organisation_of_private_person",
    "private_address_or_home_area",
    "personal_id_number",
    "contact_detail",
    "not_personal_data",
]
LABELS = {
    "private_person_name": "PERSON",
    "organisation_of_private_person": "ORG",
    "private_address_or_home_area": "ADDRESS",
    "personal_id_number": "ID",
    "contact_detail": "CONTACT",
    "not_personal_data": "",
}


@cactus.tool
def classify(category: CATEGORY):
    """Record what a word in a message is.

    Args:
        category: private_person_name = the name of a private person (first name, surname, nickname or full name, any language or spelling, even lower case); organisation_of_private_person = their employer, bank, school, clinic or landlord; private_address_or_home_area = a private address or the town or area where a person lives; personal_id_number = an ID, account, policy, case or reference number of a person; contact_detail = email, phone, username or handle; not_personal_data = an ordinary word, verb or instruction, a product, public place, public figure, job title or generic term.
    """
    return {"ok": True}


cases = json.load(open(sys.argv[1], encoding="utf-8"))["cases"]
out = []
with cactus.Cactus(tools=[classify], stateless=True) as agent:
    agent.complete('Message: "Hello there."\nIn this message, what is "Hello"? Call classify.')  # warm up
    agent.reset()
    for c in cases:
        q = f'Message: "{c["text"]}"\nIn this message, what is "{c["span"]}"? Call classify with its category.'
        t0 = time.perf_counter()
        r = agent.complete(q)
        ms = (time.perf_counter() - t0) * 1000
        agent.reset()
        # Needle holds back calls it isn't sure of; score those too (marked held_back)
        held_back = not r.get("function_calls") and bool(r.get("suppressed_calls"))
        calls = r.get("function_calls") or r.get("suppressed_calls") or []
        cat = calls[0]["arguments"].get("category") if calls else None
        label = LABELS.get(cat, None) if cat else None
        out.append({
            "span": c["span"],
            "personal": None if label is None else label != "",
            "label": label,
            "raw": cat,
            "held_back": held_back,
            "confidence": r.get("confidence"),
            "ms": round(ms),
            "decode_tps": r.get("decode_tps"),
            "peak_ram_mb": r.get("peak_ram_mb"),
            "error": r.get("error"),
        })
print(json.dumps({"model": "needle3", "results": out}))

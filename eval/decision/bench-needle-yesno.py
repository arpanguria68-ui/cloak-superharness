"""Asks Cactus Needle 3 Swaparang's two questions (yes/no, then the kind for a yes), worded as in
src/decision.ts. python bench-needle-yesno.py cases.json > needle-yesno.json
Needle only calls tools: each question is one tool with a fixed choice, in its own agent."""
import json
import sys
import time
from typing import Literal

import cactus


@cactus.tool
def judge(answer: Literal["no", "yes"]):
    """Say whether a word in a message refers to a specific private individual, or to something that is theirs.

    Args:
        answer: no = it is not about a specific private individual (an ordinary word or verb, a month, a language, a product, app or software, a brand or company mentioned in general, a public place or city mentioned as a place, a famous or public figure, or a job title); yes = it points to a specific private individual (their name, nickname, private address or home area, ID or account number, contact detail or handle, or the employer, bank, school or clinic they personally use).
    """
    return {"ok": True}


KINDS = {
    "private_address_or_home_area": "ADDRESS",
    "private_person_name": "PERSON",
    "organisation_of_private_person": "ORG",
    "personal_id_number": "ID",
    "contact_detail": "CONTACT",
}


@cactus.tool
def kind(kind: Literal["private_address_or_home_area", "private_person_name", "organisation_of_private_person", "personal_id_number", "contact_detail"]):
    """Say what kind of personal data a word in a message is.

    Args:
        kind: private_address_or_home_area = a private address or the town or area where a person lives; private_person_name = the name of a private person (first name, surname, nickname or full name, any language or spelling, even lower case); organisation_of_private_person = their employer, bank, school, clinic or landlord; personal_id_number = an ID, account, policy, case or reference number of a person; contact_detail = email, phone, username or handle.
    """
    return {"ok": True}


def call(agent, q):
    t0 = time.perf_counter()
    r = agent.complete(q)
    ms = (time.perf_counter() - t0) * 1000
    agent.reset()
    # Needle holds back calls it isn't sure of; use those too, and count them
    calls = r.get("function_calls") or r.get("suppressed_calls") or []
    held = not r.get("function_calls") and bool(r.get("suppressed_calls"))
    args = calls[0]["arguments"] if calls else {}
    return args, held, ms


cases = json.load(open(sys.argv[1], encoding="utf-8"))["cases"]
out = []
with cactus.Cactus(tools=[judge], stateless=True) as yes_agent, cactus.Cactus(tools=[kind], stateless=True) as kind_agent:
    call(yes_agent, 'Message: "Hello there."\nIn this message, does "Hello" refer to a specific private individual, or to something that is theirs?')
    call(kind_agent, 'Message: "Ask Ravi."\nIn this message, what kind of personal data is "Ravi"?')
    for c in cases:
        msg = f'Message: "{c["text"]}"\n'
        a, held, ms = call(yes_agent, msg + f'In this message, does "{c["span"]}" refer to a specific private individual, or to something that is theirs?')
        answer = a.get("answer")
        label = None if answer is None else ""
        held_kind = False
        if answer == "yes":
            k, held_kind, ms2 = call(kind_agent, msg + f'In this message, what kind of personal data is "{c["span"]}"?')
            ms += ms2
            label = KINDS.get(k.get("kind"), "PERSON")
            if label in ("CONTACT", "ID") and not any(ch.isdigit() or ch == "@" for ch in c["span"]):
                label = "PERSON"
        out.append({"span": c["span"], "personal": None if answer is None else answer == "yes", "label": label, "answer": answer,
                    "held_back": held, "held_back_kind": held_kind, "ms": round(ms)})
print(json.dumps({"model": "needle3-yesno", "results": out}))

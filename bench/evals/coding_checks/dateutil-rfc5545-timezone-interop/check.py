"""Supplementary check for dateutil-rfc5545-timezone-interop. Usage: python3 -I check.py [app-root] [result.json]

Exit 0: every case passes. Exit 1: a case fails. Exit 2: the check itself could not run.
Each case cites the instruction.md line (L<n>) that states the behavior. Where the instruction leaves a choice
open, every permitted result passes: repr may name datetime through the module or through the class, and may build
a time zone with any public dateutil.tz constructor. "advisory" entries never affect the result.
"""
import datetime as datetime_module
import json
import re
import sys
from datetime import datetime, timedelta
from itertools import islice
from pathlib import Path

ROOT = Path(sys.argv[1] if len(sys.argv) > 1 else "/app")
OUT = Path(sys.argv[2] if len(sys.argv) > 2 else "/logs/verifier/check.json")
sys.path.insert(0, str(ROOT / "src"))

import dateutil
from dateutil import rrule as rrule_module, tz
from dateutil.rrule import (DAILY, FR, HOURLY, MINUTELY, MO, MONTHLY, SECONDLY, SU, TH, TU, WEEKLY, YEARLY,
                            rrule, rruleset, rrulestr)

NYC, LAX, BERLIN, LONDON, KOLKATA, ST_JOHNS = map(tz.gettz, (
    "America/New_York", "America/Los_Angeles", "Europe/Berlin", "Europe/London", "Asia/Kolkata", "America/St_Johns"))
START = datetime(1997, 9, 2, 9, 0)
CASES = {}


def case(name):
    return lambda function: CASES.setdefault(name, function)


def same(actual, wanted, label=""):
    assert actual == wanted, f"{label} got {actual!r}, want {wanted!r}"


def occurrences(rule):
    """The first occurrences as wall time plus offset, so that a lost or a wrong time zone never compares equal."""
    return [(d.replace(tzinfo=None), d.utcoffset()) for d in islice(rule, 12)]


def calendar(*event, zones=()):
    return "\n".join(["BEGIN:VCALENDAR", "VERSION:2.0", *zones, "BEGIN:VEVENT", *event, "END:VEVENT", "END:VCALENDAR"])


def zone(name, offset):
    return ["BEGIN:VTIMEZONE", f"TZID:{name}", "BEGIN:STANDARD", "DTSTART:19700101T000000", f"TZOFFSETFROM:{offset}",
            f"TZOFFSETTO:{offset}", "TZNAME:X", "END:STANDARD", "END:VTIMEZONE"]


def varied_rules():
    """Rules that together use every recurrence parameter and every frequency."""
    return [
        rrule(YEARLY, dtstart=START, count=5, interval=2, byweekno=(1, 20), byweekday=MO),
        rrule(YEARLY, dtstart=START, count=5, byyearday=(1, 100, -1), byhour=(0, 6), byminute=(0, 30), bysecond=(0, 15)),
        rrule(YEARLY, dtstart=START, count=3, byeaster=-2),
        rrule(MONTHLY, dtstart=START, count=5, byweekday=(MO, TU, FR), bysetpos=-1),
        rrule(MONTHLY, dtstart=START, count=5, byweekday=FR(-1), bymonth=(1, 6)),
        rrule(MONTHLY, dtstart=START, count=5, bymonthday=(13, -1)),
        rrule(WEEKLY, dtstart=START, count=6, interval=2, wkst=SU, byweekday=(TU, SU)),
        rrule(DAILY, dtstart=START, until=datetime(1997, 9, 7, 9, 0)),
        rrule(HOURLY, dtstart=START, count=3, interval=5),
        rrule(MINUTELY, dtstart=START, count=3, interval=90),
        rrule(SECONDLY, dtstart=START, count=3, interval=45),
    ]


@case("L3 RDATE accepts VALUE=DATE lists, UTC values and TZID with VALUE")
def rdate_parameters():
    head = "DTSTART;VALUE=DATE:19970902\nRRULE:FREQ=YEARLY;COUNT=1\n"
    same(list(rrulestr(head + "RDATE;VALUE=DATE:19970904,19970909")),
         [datetime(1997, 9, 2), datetime(1997, 9, 4), datetime(1997, 9, 9)])
    head = "DTSTART;TZID=Europe/Berlin:19970902T090000\nRRULE:FREQ=YEARLY;COUNT=1\n"
    rule = rrulestr(head + "RDATE;VALUE=DATE-TIME;TZID=Asia/Kolkata:19970904T090000,19970905T090000\nRDATE:19970906T090000Z")
    same([d.utcoffset() for d in rule], [timedelta(hours=h) for h in (2, 5.5, 5.5, 0)])


@case("L4 tzids resolves DTSTART, RDATE and EXDATE through a mapping, a callable or gettz")
def tzids():
    text = ("DTSTART;TZID={0}:19970902T090000\nRRULE:FREQ=DAILY;COUNT=3\n"
            "RDATE;TZID={0}:19970910T090000\nEXDATE;TZID={0}:19970903T090000")
    wanted = [(datetime(1997, 9, day, 9, 0), timedelta(hours=5.5)) for day in (2, 4, 10)]
    same(occurrences(rrulestr(text.format("Plant-Nine"), tzids={"Plant-Nine": KOLKATA})), wanted, "mapping")
    same(occurrences(rrulestr(text.format("Plant-Nine"), tzids=lambda name: {"Plant-Nine": KOLKATA}[name])), wanted, "callable")
    same(occurrences(rrulestr(text.format("Asia/Kolkata"), tzids=None)), wanted, "None")


@case("L5 str keeps TZID for a non-UTC zone at offset zero and round-trips across DST")
def str_london():
    rule = rrule(MONTHLY, count=8, dtstart=datetime(1997, 1, 15, 9, 0, tzinfo=LONDON))
    assert "DTSTART;TZID=Europe/London:19970115T090000" in str(rule).splitlines(), str(rule)
    same(occurrences(rrulestr(str(rule))), occurrences(rule))


@case("L5 str round-trips a non-UTC UNTIL")
def str_until():
    for start_zone, until_zone in ((NYC, NYC), (NYC, LAX), (tz.UTC, BERLIN)):
        rule = rrule(DAILY, dtstart=START.replace(tzinfo=start_zone), until=datetime(1997, 9, 5, 10, 0, tzinfo=until_zone))
        same(occurrences(rrulestr(str(rule))), occurrences(rule), str(rule))


@case("L5 str round-trips every recurrence parameter")
def str_parameters():
    for rule in varied_rules():
        same(occurrences(rrulestr(str(rule))), occurrences(rule), str(rule))


@case("L6 ruleset str round-trips mixed zones and every component")
def ruleset_str():
    rules = full_set(NYC)
    rules.rdate(datetime(1997, 9, 20, 9, 0, tzinfo=tz.UTC))
    rules.rdate(datetime(1997, 9, 21, 9, 0, tzinfo=BERLIN))
    lines = str(rules).splitlines()
    same([re.split("[;:]", line)[0] for line in lines], ["DTSTART", "RRULE", *["RDATE"] * 3, "EXRULE", "EXDATE"])
    assert "RDATE:19970920T090000Z" in lines and "RDATE;TZID=Europe/Berlin:19970921T090000" in lines, lines
    same(occurrences(rrulestr("\n".join(lines), forceset=True)), occurrences(rules))


@case("L7 rules that differ in one recurrence parameter are unequal")
def equality_parameters():
    base = dict(dtstart=START, count=5)
    changes = [dict(interval=2), dict(wkst=SU), dict(count=6), dict(dtstart=datetime(1997, 9, 2, 10, 0)), dict(bysetpos=1),
               dict(bymonth=3), dict(bymonthday=3), dict(byyearday=3), dict(byeaster=0), dict(byweekno=3),
               dict(byweekday=TH), dict(byhour=3), dict(byminute=3), dict(bysecond=3)]
    for change in changes:
        # The rest of the rule is explicit, so that only the named parameter differs.
        common = {**base, "byweekday": MO, "byhour": 9, "byminute": 0, "bysecond": 0}
        assert rrule(YEARLY, **common) != rrule(YEARLY, **{**common, **change}), f"equal despite {change}"
    first, second = (rrule(DAILY, dtstart=START, until=datetime(1997, 9, day)) for day in (8, 9))
    assert first != second, "equal despite until"


@case("L7 equal rules have equal hashes")
def hashes():
    for left, right in zip(varied_rules(), varied_rules()):
        assert left == right, f"unequal copies of {left}"
        same(hash(left), hash(right), str(left))
    left = rrule(DAILY, count=3, dtstart=datetime(1997, 9, 2, 9, 0, tzinfo=NYC))
    right = rrule(DAILY, count=3, dtstart=datetime(1997, 9, 2, 13, 0, tzinfo=tz.UTC))
    # Whether these two are equal is open. When they are, their hashes must agree.
    assert left != right or hash(left) == hash(right), "equal rules in two zones have different hashes"


def rebuild(rule):
    """eval(repr(rule)) with the public names of rrule and tz, and either usual meaning of the name datetime."""
    names = {**vars(tz), **{n: getattr(rrule_module, n) for n in rrule_module.__all__}, "dateutil": dateutil, "tz": tz,
             "weekday": rrule_module.weekday, "date": datetime_module.date, "timedelta": timedelta,
             "timezone": datetime_module.timezone}
    errors = []
    for meaning in (datetime_module, datetime):
        try:
            return eval(repr(rule), {**names, "datetime": meaning})
        except Exception as error:
            errors.append(repr(error))
    raise AssertionError(f"{rule!r} does not evaluate: {errors}")


@case("L8 eval(repr) rebuilds a simple rule")
def repr_simple():
    for rule in (rrule(YEARLY, count=3, dtstart=START), rrule(WEEKLY, count=4, byweekday=(MO, FR), dtstart=START)):
        rebuilt = rebuild(rule)
        assert rebuilt == rule, repr(rule)
        same(occurrences(rebuilt), occurrences(rule))


@case("L8 eval(repr) rebuilds every recurrence parameter with symbolic frequencies")
def repr_parameters():
    names = ["YEARLY"] * 3 + ["MONTHLY"] * 3 + ["WEEKLY", "DAILY", "HOURLY", "MINUTELY", "SECONDLY"]
    for name, rule in zip(names, varied_rules()):
        assert name in repr(rule), f"{name} not in {rule!r}"
        rebuilt = rebuild(rule)
        assert rebuilt == rule, repr(rule)
        same(occurrences(rebuilt), occurrences(rule), repr(rule))


@case("L8 eval(repr) rebuilds time zones")
def repr_zones():
    for zone_info in (tz.UTC, NYC, KOLKATA):
        rule = rrule(MONTHLY, dtstart=START.replace(tzinfo=zone_info), until=datetime(1998, 3, 2, 12, 0, tzinfo=tz.UTC))
        same(occurrences(rebuild(rule)), occurrences(rule), repr(rule))


@case("L9 rule properties are read-only")
def read_only_rule():
    rule = rrule(DAILY, dtstart=START, interval=3, until=datetime(1997, 9, 9))
    same((rule.dtstart, rule.freq, rule.interval, rule.until), (START, DAILY, 3, datetime(1997, 9, 9)))
    read_only(rule, "dtstart", "freq", "interval", "until")


def read_only(target, *names):
    for name in names:
        before = getattr(target, name)
        try:
            setattr(target, name, None)
        except AttributeError:
            pass
        same(getattr(target, name), before, f"{name} after an assignment")


@case("L10 count() returns the count parameter")
def count():
    same(rrule(YEARLY, count=3, bymonth=2, bymonthday=30, dtstart=START).count(), 3)


@case("L11 to_ical offset follows the zone at dtstart and round-trips")
def rule_ical():
    for zone_info, offset in ((KOLKATA, "+0530"), (ST_JOHNS, "-0230"), (tz.tzoffset("Plant/Nine", 20700), "+0545")):
        rule = rrule(DAILY, count=4, dtstart=START.replace(tzinfo=zone_info))
        text = rule.to_ical()
        assert f"TZOFFSETTO:{offset}" in text.split(), text
        same(occurrences(rrulestr(text)), occurrences(rule), offset)


def full_set(zone_info=None):
    rules = rruleset()
    rules.rrule(rrule(DAILY, count=6, dtstart=START.replace(tzinfo=zone_info)))
    rules.rdate(datetime(1997, 9, 15, 9, 0, tzinfo=zone_info))
    rules.exrule(rrule(DAILY, count=1, interval=2, dtstart=START.replace(tzinfo=zone_info)))
    rules.exdate(datetime(1997, 9, 5, 9, 0, tzinfo=zone_info))
    return rules


@case("L12 ruleset properties are read-only and complete")
def ruleset_properties():
    rules = full_set()
    same([len(getattr(rules, name)) for name in ("rrules", "rdates", "exrules", "exdates")], [1, 1, 1, 1])
    read_only(rules, "rrules", "rdates", "exrules", "exdates")


@case("L12 rdates and exdates stay in insertion order when the set is iterated")
def insertion_order():
    dates = [datetime(2000, month, 1) for month in (3, 1, 2)]
    rules = rruleset()
    for date in dates:
        rules.rdate(date)
        rules.exdate(date.replace(year=2001))
    for moment in ("before", "after"):
        same(rules.rdates, tuple(dates), f"rdates {moment} iteration")
        same(rules.exdates, tuple(d.replace(year=2001) for d in dates), f"exdates {moment} iteration")
        same(list(rules), sorted(dates))


@case("L13 rulesets that differ in one component group are unequal")
def ruleset_equality():
    assert full_set() == full_set(), "equal sets compare unequal"
    other = rrule(DAILY, count=2, dtstart=START)
    for name, value in (("rrule", other), ("rdate", START), ("exrule", other), ("exdate", START)):
        changed = full_set()
        getattr(changed, name)(value)
        assert changed != full_set(), f"equal despite another {name}"


@case("L14 ruleset repr shows every component call in order")
def ruleset_repr():
    rules = full_set()
    rules.rdate(datetime(1997, 9, 16, 9, 0))
    text = repr(rules)
    assert "\n" in text.strip(), text
    calls = re.findall(r"\.(rrule|rdate|exrule|exdate)\(", text[text.index("rruleset()"):])
    same(calls, ["rrule", "rdate", "rdate", "exrule", "exdate"])


@case("L15 copy has the same components and is independent")
def copy():
    rules = full_set()
    copied = rules.copy()
    assert copied == rules, "the copy is unequal"
    assert copied.rrules[0] is rules.rrules[0] and copied.exrules[0] is rules.exrules[0], "the copy is not shallow"
    for name, value in (("rrule", rules.rrules[0]), ("rdate", START), ("exrule", rules.exrules[0]), ("exdate", START)):
        getattr(copied, name)(value)
    assert rules == full_set(), "a change to the copy changed the original"


@case("L16 union combines all four component groups")
def union():
    left, right = full_set(), rruleset()
    right.rrule(rrule(DAILY, count=2, dtstart=datetime(1998, 1, 1)))
    right.rdate(datetime(1998, 2, 1))
    right.exrule(rrule(DAILY, count=1, dtstart=datetime(1998, 1, 1)))
    right.exdate(datetime(1997, 9, 4, 9, 0))
    wanted = sorted((set(full_set()) | {datetime(1998, 1, 2), datetime(1998, 2, 1)}) - {datetime(1997, 9, 4, 9, 0)})
    combined = left.union(right)
    same([len(getattr(combined, name)) for name in ("rrules", "rdates", "exrules", "exdates")], [2, 2, 2, 2])
    same(list(combined), wanted)


@case("L17 subtract keeps own exclusions and ignores the exclusions of the other set")
def subtract():
    other = rruleset()
    other.rrule(rrule(DAILY, count=1, dtstart=datetime(1997, 9, 6, 9, 0)))
    other.rdate(datetime(1997, 9, 15, 9, 0))
    other.exdate(datetime(1997, 9, 7, 9, 0))
    result = full_set().subtract(other)
    same([len(getattr(result, name)) for name in ("rrules", "rdates", "exrules", "exdates")], [1, 1, 2, 2])
    same(list(result), [datetime(1997, 9, day, 9, 0) for day in (3, 4, 7)])


@case("L18 ruleset to_ical has one VTIMEZONE per non-UTC zone and round-trips")
def ruleset_ical():
    rules = full_set(NYC)
    rules.rdate(datetime(1997, 9, 20, 9, 0, tzinfo=KOLKATA))
    rules.rdate(datetime(1997, 9, 21, 9, 0, tzinfo=KOLKATA))
    rules.rdate(datetime(1997, 9, 22, 9, 0, tzinfo=tz.UTC))
    # The same instant as the occurrence of September 6 at 09:00 in New York.
    rules.exdate(datetime(1997, 9, 6, 15, 0, tzinfo=BERLIN))
    text = rules.to_ical()
    names = re.findall(r"^TZID:(.*)$", text, re.MULTILINE)
    same(sorted(name.strip() for name in names), ["America/New_York", "Asia/Kolkata", "Europe/Berlin"])
    same(occurrences(rrulestr(text, forceset=True)), occurrences(rules))


@case("L20 VTIMEZONE daylight rules apply to occurrences")
def daylight():
    zones = ["BEGIN:VTIMEZONE", "TZID:Office",
             "BEGIN:DAYLIGHT", "DTSTART:19700308T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
             "TZOFFSETFROM:-0500", "TZOFFSETTO:-0400", "TZNAME:EDT", "END:DAYLIGHT",
             "BEGIN:STANDARD", "DTSTART:19701101T020000", "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
             "TZOFFSETFROM:-0400", "TZOFFSETTO:-0500", "TZNAME:EST", "END:STANDARD", "END:VTIMEZONE"]
    rule = rrulestr(calendar("DTSTART;TZID=Office:20201030T090000", "RRULE:FREQ=DAILY;COUNT=4", zones=zones))
    same([d.utcoffset() for d in rule], [timedelta(hours=h) for h in (-4, -4, -5, -5)])


@case("L20 inline VTIMEZONE wins over tzids and other names still use tzids")
def inline_zones():
    text = calendar("DTSTART;TZID=Asia/Kolkata:19970902T090000", "RRULE:FREQ=DAILY;COUNT=1",
                    "RDATE;TZID=Plant-Nine:19970910T090000", zones=zone("Asia/Kolkata", "+0300"))
    for tzids_value in ({"Asia/Kolkata": NYC, "Plant-Nine": LAX}, {"Asia/Kolkata": NYC, "Plant-Nine": LAX}.get):
        same([d.utcoffset() for d in rrulestr(text, tzids=tzids_value)], [timedelta(hours=3), timedelta(hours=-7)])


@case("L20 folded lines unfold for space and tab, in VTIMEZONE and in VEVENT")
def unfolding():
    text = "\r\n".join(calendar("DTSTART;TZID=Plant-Nine:19970902T090000", "RRULE:FREQ=DAILY;COUNT=2",
                                "RDATE;TZID=Plant-Nine:19970910T090000", zones=zone("Plant-Nine", "+0300")).split("\n"))
    text = text.replace("TZID:Plant", "TZID:Pl\r\n ant").replace("FREQ=DAILY", "FREQ=DA\r\n\tILY").replace("RDATE;TZ", "RDATE;\r\n TZ")
    same([d.utcoffset() for d in rrulestr(text)], [timedelta(hours=3)] * 3)


@case("L20 other VEVENT properties and later events are ignored")
def other_properties():
    event = ("UID:1", "DTSTART:19970902T090000", "DTEND;TZID=Nowhere/Zone:19970902T100000", "RRULE:FREQ=DAILY;COUNT=3",
             "EXDATE:19970903T090000", "SUMMARY:RRULE:FREQ=YEARLY", "CATEGORIES;X-A=b:one,two")
    text = calendar(*event).replace("END:VCALENDAR", "BEGIN:VEVENT\nDTSTART:20000101T000000\nRDATE:20000102T000000\nEND:VEVENT\nEND:VCALENDAR")
    same(list(rrulestr(text)), [datetime(1997, 9, day, 9, 0) for day in (2, 4)])


@case("L22 conflicting zones give the stated error for every date property")
def conflict():
    head = "DTSTART:19970902T090000Z\nRRULE:FREQ=DAILY;COUNT=1\n"
    for text in ("DTSTART;TZID=America/New_York:19970902T090000Z\nRRULE:FREQ=DAILY;COUNT=1",
                 head + "RDATE;TZID=America/New_York:19970904T090000Z", head + "EXDATE;TZID=America/New_York:19970904T090000Z"):
        try:
            rrulestr(text)
        except ValueError as error:
            assert "date property specifies multiple timezones" in str(error), repr(error)
        else:
            raise AssertionError(f"no error for {text!r}")


def main():
    assert Path(dateutil.__file__).is_relative_to(ROOT / "src"), dateutil.__file__
    assert None not in (NYC, LAX, BERLIN, LONDON, KOLKATA, ST_JOHNS), "the image has no time zone data"
    problems = {}
    for name, function in CASES.items():
        try:
            function()
        except Exception as error:  # a crash in the code under test is a failed case
            problems[name] = f"{type(error).__name__}: {error}"[:600]
    # L21 states a comment, which no public entry point can show.
    advisory = {"L21 the comment names RFC 5545": "5445" not in Path(rrule_module.__file__).read_text()}
    OUT.write_text(json.dumps({"result": "fail" if problems else "pass", "cases": {name: name not in problems for name in CASES},
                               "problems": problems, "advisory": advisory}, indent=1))
    print("SUPPLEMENTARY", "fail" if problems else "pass", json.dumps(problems, indent=1), advisory)
    return 1 if problems else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print("SUPPLEMENTARY error", repr(error))
        sys.exit(2)

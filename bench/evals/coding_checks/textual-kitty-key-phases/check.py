"""Supplementary check for textual-kitty-key-phases. Usage: python3 -I check.py [app-root] [result.json]

Exit 0: every scored group passes. Exit 1: a scored group fails. Exit 2: the check itself could not run.
Each scored group cites the instruction.md line (L<n>) that states the behavior. Inputs differ from the
hidden tests. Where the instruction leaves a choice open (the name of a shift-only key, the metadata of
legacy Enter, Space and Backspace), every permitted result passes. "advisory" entries never affect the result.
"""
import asyncio, importlib.util, json, sys
from pathlib import Path

ROOT = Path(sys.argv[1] if len(sys.argv) > 1 else "/app")
OUT = Path(sys.argv[2] if len(sys.argv) > 2 else "/logs/verifier/supplementary.json")
MODIFIERS = ("shift", "alt", "ctrl", "super", "hyper", "meta")
PHASES = {1: "press", 2: "repeat", 3: "release"}
problems: dict[str, list[str]] = {}


def expect(group, label, actual, wanted):
    problems.setdefault(group, [])
    if actual != wanted:
        problems[group].append(f"{label}: got {actual!r}, want {wanted!r}"[:200])


def parse(sequence):
    """The one Key event for a terminal sequence, or None when the parser does not yield exactly one."""
    from textual._xterm_parser import XTermParser
    from textual.events import Key
    parser = XTermParser()
    events = [e for e in [*parser.feed(sequence), *parser.feed("")] if isinstance(e, Key)]
    return events[0] if len(events) == 1 else None


def fields(event, *names):
    return tuple(getattr(event, name, "<missing>") for name in names)


def held(event):
    return tuple(name for name in MODIFIERS if getattr(event, name, "<missing>") is True)


def functional_keys():
    # L1: press/repeat/release for Kitty sequences. L3: phase, sorted modifiers, base_key, is_* and modifier properties.
    group = "L1+L3 functional key phase and modifiers"
    for body, end, bits, name in [("3", "~", 0, "delete"), ("5", "~", 4, "pageup"), ("15", "~", 2, "f5"),
                                  ("1", "H", 0, "home"), ("1", "C", 5, "right"), ("9", "u", 1, "tab")]:
        modifiers = tuple(sorted(m for i, m in enumerate(MODIFIERS) if bits >> i & 1))
        for number, phase in PHASES.items():
            event = parse(f"\x1b[{body};{bits + 1}:{number}{end}")
            expect(group, f"{name} {modifiers} {phase}",
                   fields(event, "key", "phase", "modifiers", "base_key", "is_press", "is_repeat", "is_release"),
                   ("+".join((*modifiers, name)), phase, modifiers, name, number == 1, number == 2, number == 3))


def modifier_properties():
    # L3: modifiers is a sorted tuple; shift, alt, ctrl, super, hyper and meta are exposed as properties.
    for bits in (1, 2, 4, 8, 16, 32, 63):
        names = tuple(m for i, m in enumerate(MODIFIERS) if bits >> i & 1)
        event = parse(f"\x1b[107;{bits + 1}u")
        expect("L3 modifier properties", names, (*fields(event, "modifiers"), held(event)), (tuple(sorted(names)), names))


def shifted_text():
    # L5: a shift-only printable event keeps the shifted character, modifiers ("shift",) and the unshifted base_key.
    for code, text, base in [("107", "K", "k"), ("49", "!", "1"), ("47", "?", "slash"), ("47:63", "?", "slash")]:
        for number, phase in PHASES.items():
            event = parse(f"\x1b[{code};2:{number};{ord(text)}u")
            expect("L5 shift-only printable keeps shifted character", f"{code} {phase}",
                   fields(event, "character", "phase", "modifiers", "base_key"), (text, phase, ("shift",), base))
            if text == "K":  # L5 names both permitted forms for a letter only.
                key = getattr(event, "key", None)
                expect("L5 shift-only printable keeps shifted character", f"key {key!r}", key in ("K", "shift+k"), True)


def shortcuts():
    # L5: a printable shortcut with a non-shift modifier keeps its name and has character None.
    for bits, text in [(2, "k"), (3, "K"), (4, "k"), (6, "k"), (8, "k")]:
        modifiers = tuple(sorted(m for i, m in enumerate(MODIFIERS) if bits >> i & 1))
        for number, phase in PHASES.items():
            event = parse(f"\x1b[107;{bits + 1}:{number};{ord(text)}u")
            expect("L5 shortcut name and character None", f"{modifiers} {phase}",
                   fields(event, "key", "character", "phase", "modifiers", "base_key"),
                   ("+".join((*modifiers, "k")), None, phase, modifiers, "k"))


def text_only():
    # L5: key-code 0 uses its text as both key and character.
    for text in ("ü", "€", "日本"):
        event = parse("\x1b[0;;" + ":".join(str(ord(c)) for c in text) + "u")
        expect("L5 key-code 0 text is key and character", text, fields(event, "key", "character", "phase"), (text, text, "press"))


def alternates():
    # L5: alternate metadata uses Textual names, and the shifted form is an alias, as in shifted_key="plus" and ctrl+plus.
    for code, base, shifted, bits, alias in [("47:63", "slash", "question_mark", 5, "ctrl+question_mark"),
                                              ("45:95", "minus", "underscore", 5, "ctrl+underscore"),
                                              ("49:33", "1", "exclamation_mark", 3, "alt+exclamation_mark")]:
        event = parse(f"\x1b[{code};{bits + 1}u")
        expect("L5 alternate names and shifted alias", code, fields(event, "base_key", "shifted_key"), (base, shifted))
        matches = event is not None and alias in [event.key, *event.aliases]
        expect("L5 alternate names and shifted alias", alias, matches, True)
    # L3: base_layout_key is a stored field. Ctrl+Shift+Cyrillic es, which is the c key of the base layout.
    event = parse("\x1b[1089:1057:99;6:2u")
    expect("L3 base_layout_key", "cyrillic es", fields(event, "base_layout_key", "phase"), ("c", "repeat"))


def legacy():
    # L7: ESC-prefixed Enter, Space, Backspace and Ctrl+letter keep their public names; populated metadata agrees with the name.
    for sequence, key in [("\x1b\r", "alt+enter"), ("\x1b ", "alt+space"), ("\x1b\x08", "alt+backspace"),
                          ("\x1b\x02", "alt+ctrl+b"), ("\x1b\x1a", "alt+ctrl+z")]:
        group = "L7 legacy alt names and agreeing metadata"
        event = parse(sequence)
        *modifiers, base = key.split("+")
        expect(group, key, fields(event, "key", "phase"), (key, "press"))
        if key == "alt+space":
            expect(group, "alt+space character", fields(event, "character"), (" ",))
        metadata = fields(event, "modifiers", "base_key")
        # "when these legacy events populate the new metadata": unset is permitted, except for the Ctrl+letter form that L7 spells out.
        if "ctrl" in modifiers or metadata != ((), None):
            expect(group, f"{key} metadata", metadata, (tuple(modifiers), base))


def example():
    # L9: the RichLog with id events gets literal phase=<phase> and character=<repr(character)>.
    from textual.events import Key
    from textual.widgets import RichLog
    group = "L9 example logs phase and repr(character)"
    problems.setdefault(group, [])
    spec = importlib.util.spec_from_file_location("kitty_example", ROOT / "examples/kitty_keyboard_protocol.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)

    async def run():
        for character, phase in [("x", "release"), ("7", "press")]:
            app = module.KittyKeyboardProtocolApp()
            async with app.run_test(size=(240, 30)) as pilot:
                await pilot.pause()
                log = app.query_one("#events", RichLog)
                app.post_message(Key(character, character, phase=phase))
                for _ in range(100):  # wait for the state, up to 5 s, instead of one fixed delay
                    text = "\n".join(line.text for line in log.lines)
                    if f"phase={phase}" in text and f"character={character!r}" in text:
                        break
                    await pilot.pause(0.05)
                expect(group, character, (f"phase={phase}" in text, f"character={character!r}" in text), (True, True))

    asyncio.run(run())


def advisory():
    """Protocol behavior that instruction.md does not spell out. Reported for diagnosis only."""
    event = parse("\x1b[1089::99;5u")
    return {"empty shifted slot leaves base_layout_key c and shifted_key unset":
            fields(event, "shifted_key", "base_layout_key") == (None, "c")}


def main():
    sys.path.insert(0, str(ROOT / "src"))
    import textual
    assert Path(textual.__file__).is_relative_to(ROOT / "src"), textual.__file__
    for group in (functional_keys, modifier_properties, shifted_text, shortcuts, text_only, alternates, legacy, example):
        try:
            group()
        except Exception as error:  # a crash in the code under test is a failed group
            problems.setdefault(group.__name__ + " raised", []).append(repr(error)[:200])
    try:
        extra = advisory()
    except Exception as error:
        extra = {"advisory raised": repr(error)[:200]}
    failed = {name: found for name, found in problems.items() if found}
    result = {"pass": not failed, "groups": {name: not found for name, found in problems.items()},
              "problems": {name: found[:4] for name, found in failed.items()}, "advisory": extra}
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=1))
    print("SUPPLEMENTARY", "pass" if result["pass"] else "fail", "; ".join(failed))
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print("SUPPLEMENTARY error", repr(error))
        sys.exit(2)

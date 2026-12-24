"""Supplementary check for sqlfmt-create-table-ddl-formatting. Usage: python3 -I check.py [app-root] [result.json]

Exit 0: every scored group passes. Exit 1: a scored group fails. Exit 2: the check itself could not run.
Each scored group cites the requirement (R1 to R8), section of instruction.md, or README.md line that states the
behavior. Inputs differ from the hidden tests. The instruction does not state the space between a word such as in,
or, not, default or options and its "(", or blank lines, so both forms pass. Groups named "disputed ..." and "advisory"
entries never affect the result.
"""
import json, re, sys
from pathlib import Path

ROOT = Path(sys.argv[1] if len(sys.argv) > 1 else "/app")
OUT = Path(sys.argv[2] if len(sys.argv) > 2 else "/logs/verifier/check.json")
LONG = "a_deliberately_long_identifier_for_this_statement"
problems: dict[str, list[str]] = {}


def expect(group, label, actual, wanted):
    problems.setdefault(group, [])
    if actual != wanted:
        problems[group].append(f"{label}: got {actual!r}, want {wanted!r}"[:900])


def attempt(function, *arguments):
    """The result, or the error as text, so that one crash fails one case."""
    try:
        return function(*arguments)
    except Exception as error:
        return f"raised {type(error).__name__}: {error}"[:300]


def fmt(source):
    from sqlfmt.api import format_string
    from sqlfmt.mode import Mode
    return format_string(source, Mode())


def layout(text):
    text = re.sub(r"\b(in|or|and|not|default|options) \(", r"\1(", text)
    return [line.rstrip() for line in text.splitlines() if line.strip()]


def table(*items, post=(), name="create table t", semicolon=True):
    body = [f"    {item}{',' if i < len(items) - 1 else ''}" for i, item in enumerate(items)]
    return layout("\n".join([f"{name} (", *body, ")", *post, *([";"] if semicolon else [])]))


def expect_layout(group, label, source, wanted):
    result = attempt(fmt, source)
    expect(group, label, layout(result), wanted)


def whole_statements():
    # R1, R2, R4 to R8 on one complete statement. This replaces the coverage of the disputed fixtures 201 and 203.
    group = "R1-R8 whole statement layout"
    expect_layout(group, "every clause", (
        "CREATE TABLE IF NOT EXISTS shop.stock (item_id INT64 NOT NULL, bin_id INT64 REFERENCES bins (id), "
        "price NUMERIC(12,4) DEFAULT 0 NOT NULL, state STRING CONSTRAINT ck_state CHECK(state IN ('New', 'Old')), "
        "parts ARRAY<STRUCT<code STRING, qty INT64>>, PRIMARY KEY(item_id,bin_id), UNIQUE(state), CHECK(price >= 0), "
        "FOREIGN KEY(bin_id) REFERENCES bins (id), CONSTRAINT ck_item CHECK(item_id > 0)) "
        "PARTITION BY DATE (made_at) CLUSTER BY item_id, bin_id OPTIONS(description = 'Stock');"),
        table("item_id int64 not null", "bin_id int64 references bins(id)", "price numeric(12, 4) default 0 not null",
              "state string constraint ck_state check (state in ('New', 'Old'))",
              "parts array<struct<code string, qty int64>>", "primary key (item_id, bin_id)", "unique (state)",
              "check (price >= 0)", "foreign key (bin_id) references bins(id)", "constraint ck_item check (item_id > 0)",
              name="create table if not exists shop.stock",
              post=("partition by date(made_at)", "cluster by item_id, bin_id", "options (description = 'Stock')")))
    expect_layout(group, "names that begin like constraint keywords",
                  "CREATE TABLE t (primary_contact STRING, checksum STRING NOT NULL, unique_visits INT64);",
                  table("primary_contact string", "checksum string not null", "unique_visits int64"))


def brackets():
    # R3: no space between a type, function or referenced table name and its "(", one space after each comma inside.
    expect_layout("R3 bracket rules and nested types", "spaced names", (
        "CREATE TABLE t (a DECIMAL (10,2) DEFAULT ROUND (1.25,1), b ARRAY<STRUCT<k VARCHAR (20), v ARRAY<NUMERIC (8,3)>>>, "
        "c STRING CHECK (LENGTH (c) > 3), FOREIGN KEY (a,b) REFERENCES crm.people (id,kind));"),
        table("a decimal(10, 2) default round(1.25, 1)", "b array<struct<k varchar(20), v array<numeric(8, 3)>>>",
              "c string check (length(c) > 3)", "foreign key (a, b) references crm.people(id, kind)"))


def named_constraints():
    # R5: CONSTRAINT name ... is on its own indented line with its argument list on that single line.
    for kind, wanted in [("PRIMARY KEY(a,b)", "primary key (a, b)"), ("UNIQUE(b)", "unique (b)"),
                         ("FOREIGN KEY(a) REFERENCES u (id)", "foreign key (a) references u(id)")]:
        expect_layout("R5 named table constraints on one line", kind,
                      f"CREATE TABLE t (a INT64, b INT64, CONSTRAINT rule_1 {kind});",
                      table("a int64", "b int64", f"constraint rule_1 {wanted}"))


def long_lines():
    # Constraints: a column definition or post-body clause may exceed the limit in its minimal single-line form.
    # R3, R4 and R6: nested types, inline constraints and post-body argument lists stay on that line.
    group = "R3+R4+R6 long columns and post-body clauses stay on one line"
    column = f"{LONG} array<struct<first_key string, second_key string, third_key string>> not null"
    inline = f"{LONG}_b string default 'pending review' not null references {LONG}_c(id)"
    expect_layout(group, "column", f"CREATE TABLE t ({column}, {inline}, c INT64);", table(column, inline, "c int64"))
    cluster = f"cluster by {LONG}_a, {LONG}_b"
    options = f"options (description = '{'long text ' * 8}', expiration_days = 30)"
    expect_layout(group, "post-body", f"CREATE TABLE t (a INT64) {cluster} {options};",
                  table("a int64", post=(cluster, options)))


def statement_ends():
    # R1 to R7 hold for a CREATE TABLE that ends its source without a semicolon.
    for label, tail, post in [("plain", "", ()), ("newline", "\n", ()), ("post-body", " PARTITION BY DATE(d)\n", ("partition by date(d)",))]:
        expect_layout("R1-R7 no final semicolon", label, f"CREATE TABLE t (a INT64, PRIMARY KEY (a)){tail}",
                      table("a int64", "primary key (a)", post=post, semicolon=False))


def several_statements():
    # R1, R2 and R7 hold for each CREATE TABLE of a file. README.md line 19: input line breaks are largely ignored.
    first, second = "CREATE TABLE t (a INT64, b STRING);", "CREATE TABLE u (c INT64) PARTITION BY c;"
    wanted = table("a int64", "b string") + table("c int64", name="create table u", post=("partition by c",))
    query = ["select c", "from u", "where c < 1", ";"]
    for label, gap in [("own lines", "\n"), ("one line", " ")]:
        group = f"R1+R2+R7 several statements on {label}"
        expect_layout(group, "tables", first + gap + second, wanted)
        expect_layout(group, "tables and a query", first + gap + second + gap + "SELECT c FROM u WHERE c < 1;", wanted + query)


def pass_through():
    # Out of Scope: CREATE TABLE AS SELECT and CREATE TABLE ... LIKE ... must pass through unchanged.
    for label, source in [
        ("columns", "CREATE TABLE t (A INT64,   B STRING)\nAS SELECT A,  B FROM x;"),
        ("columns and partition", "CREATE TABLE t (A INT64)\nPARTITION BY DATE(D)\nAS\nSELECT A,  B\nFROM x;"),
        ("columns, cluster and options", "CREATE TABLE t (A INT64) CLUSTER BY A OPTIONS(x=1) AS SELECT A,  B FROM x;"),
        ("partition", "CREATE TABLE t PARTITION BY DATE(D) AS SELECT A,  B FROM x;"),
        ("if not exists", "CREATE TABLE IF NOT EXISTS t AS (SELECT A,  B FROM x);"),
        ("like", "CREATE TABLE ds.T  LIKE ds.S;"),
    ]:
        result = attempt(fmt, source)
        expect("Out of Scope statements pass through unchanged", label, result.strip(), source)


def comments():
    # README.md line 19: "sqlfmt maintains comments". The base commit keeps these comments. Any position of a comment passes.
    # The instruction does not mention comments, so this group is reported but never scores.
    source = ("-- top note\nCREATE TABLE t (\n  a INT64, -- the first, (old) one\n  -- about b\n  b STRING NOT NULL,\n"
              "  -- keys\n  PRIMARY KEY (a)\n)\n-- layout note\nPARTITION BY a;\n")
    result = attempt(fmt, source)
    notes = ["top note", "the first, (old) one", "about b", "keys", "layout note"]
    group = "disputed: README comments are maintained"
    expect(group, "comments", [note for note in notes if f"-- {note}" in result], notes)
    expect(group, "layout", layout(re.sub(r"--.*", "", result)),
           table("a int64", "b string not null", "primary key (a)", post=("partition by a",)))


def parse(source):
    from sqlfmt.ddl import parse_ddl_table
    from sqlfmt.mode import Mode
    mode = Mode()
    return parse_ddl_table(mode.dialect.initialize_analyzer(mode.line_length).parse_query(source_string=source).lines)


def parsing():
    # Required Module: any parsed representation, every terminating keyword, original spacing, lowercase types.
    group = "Required Module parse_ddl_table"
    source = ("CREATE TABLE   ds.t(a NUMERIC( 10,2 ) NOT NULL,b   ARRAY<STRUCT<k  STRING,v INT64>>,\n c STRING\n DEFAULT 'x, (y', "
              "d INT64 NULL, e INT64 REFERENCES u(id), f VARCHAR (9) CHECK (f IN ('p','q')), g INT64 CONSTRAINT q UNIQUE,\n"
              " h TIMESTAMP WITH TIME ZONE, -- one, two\n CHECK(a>0),CONSTRAINT n CHECK (d>1), PRIMARY KEY(a,b), UNIQUE (b), "
              "FOREIGN KEY (a) REFERENCES z(id));")
    result = attempt(parse, source)
    columns = [("a", "numeric( 10,2 )", True), ("b", "array<struct<k  string,v int64>>", False), ("c", "string", True),
               ("d", "int64", True), ("e", "int64", True), ("f", "varchar (9)", True), ("g", "int64", True),
               ("h", "timestamp with time zone", False)]
    if isinstance(result, str) or result is None:
        expect(group, "result", result, "a DdlTable")
        return
    expect(group, "table_name", result.table_name, "ds.t")
    expect(group, "columns", [(c.name, c.type_name, c.has_inline_constraint) for c in result.columns], columns)
    expect(group, "counts", (result.column_count, result.constraint_count), (8, 5))
    expect(group, "unconstrained_columns", [c.name for c in result.unconstrained_columns], ["b", "h"])
    keywords = [c.keyword for c in result.table_constraints]
    expect(group, "lowercase keywords", keywords, [keyword.lower() for keyword in keywords])
    # A named constraint can report "constraint" or its kind. The instruction does not say which.
    found = [word in keyword for word, keyword in zip(("check", "", "primary", "unique", "foreign"), keywords)]
    expect(group, f"keyword kinds {keywords}", found, [True] * 5)


def advisory():
    """Behavior that instruction.md leaves open or states in two ways. Reported for diagnosis only."""
    long_key = attempt(fmt, f"CREATE TABLE t (a INT64, PRIMARY KEY ({LONG}_a, {LONG}_b));")
    trailing = attempt(fmt, "CREATE TABLE t (a INT64, b STRING,);")
    like = "CREATE TABLE t (LIKE Src INCLUDING ALL);"
    block = attempt(fmt, "create table t (\n a int64 /* x */ not null -- y\n) -- z\npartition by a;")
    membership = attempt(fmt, "create table t (a string check (a in ('x')));")
    return {
        "long table constraint respects the line limit (R5 asks for a single line)": max(map(len, long_key.splitlines())) <= 88,
        "a trailing comma of the input is removed": layout(trailing) == table("a int64", "b string"),
        "LIKE inside the parentheses passes through": attempt(fmt, like).strip() == like,
        "a block comment inside a column survives": all(note in block for note in ("/* x */", "-- y", "-- z")),
        "in keeps the space that sqlfmt writes outside DDL": "in ('x')" in membership,
    }


def main():
    sys.path.insert(0, str(ROOT / "src"))
    import sqlfmt.api
    assert Path(sqlfmt.api.__file__).is_relative_to(ROOT / "src"), sqlfmt.api.__file__
    for group in (whole_statements, brackets, named_constraints, long_lines, statement_ends, several_statements,
                  pass_through, comments, parsing):
        try:
            group()
        except Exception as error:  # a crash in the code under test is a failed group
            problems.setdefault(group.__name__ + " raised", []).append(repr(error)[:300])
    try:
        extra = advisory()
    except Exception as error:
        extra = {"advisory raised": repr(error)[:300]}
    failed = {name: found for name, found in problems.items() if found}
    result = {"pass": all(name.startswith("disputed") for name in failed), "groups": {name: not found for name, found in problems.items()},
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

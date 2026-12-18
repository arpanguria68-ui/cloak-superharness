# SPDX-License-Identifier: AGPL-3.0-only
"""
Profile a spreadsheet or data file before an AI writes code for it.

    python profile-table.py FILE [--rows 30] [--sheet NAME]

Prints, for each sheet: its size, where the header row is, each column's type, how many cells are
filled and how many are distinct, safe ranges for numbers and dates, and the first rows as CSV.
An agent reads this (through Swaparang, which masks the sample rows), writes its code, and runs that
code on the whole file on this machine. The other rows never leave it.

Works with .xlsx .xlsm .xls .csv .tsv .txt .json .jsonl .parquet. Needs pandas (and openpyxl for Excel).
"""
import argparse
import datetime as dt
import io
import sys
import warnings

warnings.filterwarnings("ignore")
try:
    import pandas as pd
except ImportError:
    sys.exit("pandas is not installed: run  python -m pip install pandas openpyxl")


def read_all(path, sheet):
    low = path.lower()
    if low.endswith((".xlsx", ".xlsm", ".xls")):
        raw = pd.read_excel(path, sheet_name=sheet if sheet else None, header=None, dtype=object)
        return raw if isinstance(raw, dict) else {sheet: raw}
    if low.endswith(".parquet"):
        return {"data": pd.read_parquet(path)}
    if low.endswith((".json", ".jsonl", ".ndjson")):
        return {"data": pd.read_json(path, lines=not low.endswith(".json"))}
    sep = "\t" if low.endswith(".tsv") else None
    return {"data": pd.read_csv(path, sep=sep, engine="python", header=None, dtype=object)}


def find_header(raw):
    """The first of the top rows that is mostly filled with text: title rows above a table are common in Excel."""
    if raw.empty:
        return 0
    widest = raw.notna().sum(axis=1).max()
    for i in range(min(15, len(raw))):
        row = raw.iloc[i]
        filled = row.dropna()
        if len(filled) >= max(2, 0.6 * widest) and sum(isinstance(v, str) for v in filled) >= 0.6 * len(filled):
            return i
    return 0


def with_header(raw):
    if not all(isinstance(c, int) for c in raw.columns):
        return raw, None  # already has column names (json, parquet)
    h = find_header(raw)
    names, seen = [], {}
    for k, v in enumerate(raw.iloc[h]):
        name = str(v).strip() if pd.notna(v) and str(v).strip() else f"column {k + 1}"
        seen[name] = seen.get(name, 0) + 1
        names.append(name if seen[name] == 1 else f"{name} ({seen[name]})")
    df = raw.iloc[h + 1 :].reset_index(drop=True)
    df.columns = names
    df = df.dropna(how="all").dropna(axis=1, how="all")
    return df.infer_objects(), h + 1


def describe(col):
    s = col.dropna()
    filled, distinct = len(s), s.nunique()
    if filled and (pd.api.types.is_datetime64_any_dtype(s) or all(isinstance(v, (dt.date, dt.datetime, pd.Timestamp)) for v in s)):
        d = pd.to_datetime(s, errors="coerce")
        return "date", filled, distinct, f"years {d.min().year} to {d.max().year}"
    num = pd.to_numeric(s, errors="coerce")
    if filled and num.notna().all():
        ints = (num % 1 == 0).all()
        # whole numbers, all different, of four digits or more, are identifiers (employee, account, phone):
        # their range would show real ones
        if ints and distinct == filled and num.abs().min() >= 1000:
            return "identifier (number)", filled, distinct, ""
        return ("whole number" if ints else "number"), filled, distinct, f"{num.min():g} to {num.max():g}, total {num.sum():g}"
    dates = pd.to_datetime(s, errors="coerce", format="mixed") if filled else s
    if filled and dates.notna().mean() > 0.9 and s.astype(str).str.contains(r"\d{4}|\d{1,2}[-/]\d{1,2}").mean() > 0.9:
        return "date", filled, distinct, f"years {dates.min().year} to {dates.max().year}"
    lengths = s.astype(str).str.len()
    kind = "text (repeating values)" if distinct <= max(12, filled // 5) else "text"
    return kind, filled, distinct, f"{lengths.min()} to {lengths.max()} characters"


def main():
    ap = argparse.ArgumentParser(description="Profile a spreadsheet or data file before an AI writes code for it.")
    ap.add_argument("file")
    ap.add_argument("--rows", type=int, default=30, help="sample rows to print (default 30)")
    ap.add_argument("--sheet", help="one sheet only")
    a = ap.parse_args()
    out = io.StringIO()
    for name, raw in read_all(a.file, a.sheet).items():
        df, header_row = with_header(raw)
        where = f", header on row {header_row}" if header_row and header_row > 1 else ""
        print(f'Sheet "{name}": {len(df)} rows x {len(df.columns)} columns{where}', file=out)
        print("column,type,filled,distinct,range", file=out)
        for c in df.columns:
            kind, filled, distinct, rng = describe(df[c])
            cell = lambda v: f'"{v}"' if "," in str(v) else str(v)
            print(",".join(cell(x) for x in (c, kind, filled, distinct, rng)), file=out)
        n = min(a.rows, len(df))
        print(f"\nFirst {n} rows:", file=out)
        print(df.head(n).to_csv(index=False).rstrip("\n"), file=out)
        print("", file=out)
    sys.stdout.write(out.getvalue())


if __name__ == "__main__":
    main()

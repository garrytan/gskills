#!/usr/bin/env python3
"""Private 0700 workspace, EPUB extraction, contiguous renumbering, and verified cleanup for book-mirror."""
import argparse
import codecs
import json
import os
import pathlib
import posixpath
import re
import shutil
import stat
import tempfile
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile
from html.parser import HTMLParser

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
MAX_XML_BYTES = 2 * 1024 * 1024
MAX_MEMBER_BYTES = 10 * 1024 * 1024
MAX_TOTAL_BYTES = 100 * 1024 * 1024


def validate_slug(slug: str) -> str:
    if not SLUG_RE.fullmatch(slug or ""):
        raise SystemExit(f"Invalid SLUG (must be lowercase kebab-case [a-z0-9-]): {slug!r}")
    return slug


def canonical_tmp_root() -> tuple[str, str]:
    raw_tmp = os.path.normpath(os.environ.get("TMPDIR") or "/tmp")
    tmp_root = os.path.realpath(raw_tmp)
    if not tmp_root or tmp_root == "/":
        raise SystemExit(f"Refusing unsafe TMPDIR: {tmp_root!r}")
    return raw_tmp, tmp_root


def verify_workspace(work: str, slug: str, require_index: bool = False) -> str:
    validate_slug(slug)
    raw_tmp, tmp_root = canonical_tmp_root()
    raw = (work or "").strip().rstrip("/")
    if not raw or not os.path.isabs(raw) or os.path.islink(raw):
        raise SystemExit(f"Refusing relative or symlink workspace path: {work!r}")
    parent_raw, name = os.path.dirname(raw), os.path.basename(raw)
    if not name.startswith(f"book-mirror-{slug}.") or parent_raw not in (tmp_root, raw_tmp):
        raise SystemExit(f"Workspace not directly under canonical temp root {tmp_root}: {work!r}")
    real_work = os.path.realpath(raw)
    if os.path.dirname(real_work) != tmp_root:
        raise SystemExit(f"Canonical workspace escaped temp root: {real_work!r}")
    try:
        st = os.lstat(real_work)
    except FileNotFoundError:
        raise SystemExit(f"Workspace missing (stop and start a fresh extraction): {real_work!r}")
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or (stat.S_IMODE(st.st_mode) & 0o077) != 0:
        raise SystemExit(f"Workspace unowned or not 0700 private: {real_work!r}")
    marker = os.path.join(real_work, ".book-mirror-workspace")
    try:
        mst = os.lstat(marker)
    except FileNotFoundError:
        raise SystemExit(f"Workspace marker missing: {marker!r}")
    if not stat.S_ISREG(mst.st_mode) or mst.st_uid != os.getuid() or pathlib.Path(marker).read_text(encoding="utf-8").strip() != slug:
        raise SystemExit(f"Workspace marker invalid: {marker!r}")
    if require_index:
        ch = os.path.join(real_work, "chapters")
        idx = os.path.join(real_work, "INDEX.tsv")
        try:
            cst, ist = os.lstat(ch), os.lstat(idx)
        except FileNotFoundError as err:
            raise SystemExit(f"Resume workspace incomplete ({err.filename}); stop and re-extract cleanly")
        if not stat.S_ISDIR(cst.st_mode) or cst.st_uid != os.getuid() or (stat.S_IMODE(cst.st_mode) & 0o077) != 0:
            raise SystemExit(f"Resume chapters directory invalid: {ch!r}")
        if not stat.S_ISREG(ist.st_mode) or ist.st_uid != os.getuid():
            raise SystemExit(f"Resume INDEX.tsv invalid: {idx!r}")
    return real_work


def cmd_init(args: argparse.Namespace) -> None:
    slug = validate_slug(args.slug)
    if args.resume:
        real_work = verify_workspace(args.resume, slug, require_index=True)
        print(json.dumps({"ok": True, "resumed": True, "slug": slug, "work_dir": real_work}))
        return
    _, tmp_root = canonical_tmp_root()
    os.umask(0o077)
    work = tempfile.mkdtemp(prefix=f"book-mirror-{slug}.", dir=tmp_root)
    os.chmod(work, 0o700)
    for sub in ("chapters", "frontmatter", "retrieval"):
        os.mkdir(os.path.join(work, sub), 0o700)
    marker = os.path.join(work, ".book-mirror-workspace")
    fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(slug + "\n")
    print(json.dumps({"ok": True, "resumed": False, "slug": slug, "work_dir": work}))


class TextExtractor(HTMLParser):
    BLOCKS = {"p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "br", "hr", "tr"}

    def __init__(self) -> None:
        super().__init__()
        self.skip = False
        self.out: list[str] = []

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag in ("script", "style"):
            self.skip = True
        elif tag in self.BLOCKS:
            self.out.append("\n\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in ("script", "style"):
            self.skip = False
        elif tag in self.BLOCKS:
            self.out.append("\n\n")

    def handle_data(self, data: str) -> None:
        if not self.skip:
            self.out.append(data)


def decode_xhtml(raw: bytes, member: str) -> str:
    for bom, enc in (
        (codecs.BOM_UTF8, "utf-8-sig"),
        (codecs.BOM_UTF32_LE, "utf-32"),
        (codecs.BOM_UTF32_BE, "utf-32"),
        (codecs.BOM_UTF16_LE, "utf-16"),
        (codecs.BOM_UTF16_BE, "utf-16"),
    ):
        if raw.startswith(bom):
            return raw.decode(enc)
    m = re.match(rb'^\s*<\?xml[^>]*encoding=[\x27\x22]([A-Za-z0-9._-]+)[\x27\x22]', raw[:200])
    enc = m.group(1).decode("ascii") if m else "utf-8"
    try:
        return raw.decode(enc)
    except (LookupError, UnicodeDecodeError) as err:
        raise RuntimeError(f"Unable to decode EPUB member {member} as {enc}: {err}") from err


def cmd_extract_epub(args: argparse.Namespace) -> None:
    real_work = verify_workspace(args.work_dir, args.slug)
    ch_dir = os.path.join(real_work, "chapters")
    final_index = os.path.join(real_work, "INDEX.tsv")
    tmp_index = os.path.join(real_work, "INDEX.tsv.tmp")
    for stale in (final_index, tmp_index):
        if os.path.exists(stale):
            os.unlink(stale)

    total_bytes = 0

    def read_bounded(z: zipfile.ZipFile, member: str, max_bytes: int) -> bytes:
        nonlocal total_bytes
        info = z.getinfo(member)
        if info.file_size > max_bytes or total_bytes + info.file_size > MAX_TOTAL_BYTES:
            raise RuntimeError(f"EPUB member {member} exceeds expanded size limit")
        limit = min(max_bytes, MAX_TOTAL_BYTES - total_bytes)
        with z.open(info) as fp:
            data = fp.read(limit + 1)
        if len(data) > limit:
            raise RuntimeError(f"EPUB member {member} exceeded expanded size limit ({limit} bytes)")
        total_bytes += len(data)
        return data

    written: list[str] = []
    warnings: list[str] = []
    try:
        with zipfile.ZipFile(args.book) as z:
            names = set(z.namelist())
            c = ET.fromstring(read_bounded(z, "META-INF/container.xml", MAX_XML_BYTES))
            opf_path = next(e.attrib["full-path"] for e in c.iter() if e.tag.endswith("rootfile"))
            opf_dir = posixpath.dirname(opf_path)
            opf = ET.fromstring(read_bounded(z, opf_path, MAX_XML_BYTES))
            manifest = {
                e.attrib["id"]: urllib.parse.unquote(e.attrib["href"])
                for e in opf.iter()
                if e.tag.endswith("item") and "id" in e.attrib and "href" in e.attrib
            }
            spine = [e.attrib["idref"] for e in opf.iter() if e.tag.endswith("itemref") and "idref" in e.attrib]
            width = max(3, len(str(len(spine))))
            with open(tmp_index, "w", encoding="utf-8") as idx:
                for n, idref in enumerate(spine, 1):
                    href = manifest.get(idref)
                    if not href:
                        warnings.append(f"spine item {idref!r} missing from manifest")
                        continue
                    member = posixpath.normpath(posixpath.join(opf_dir, href)) if opf_dir else posixpath.normpath(href)
                    if member.startswith("..") or member not in names:
                        warnings.append(f"skipping unresolvable spine member {member!r}")
                        continue
                    p = TextExtractor()
                    p.feed(decode_xhtml(read_bounded(z, member, MAX_MEMBER_BYTES), member))
                    p.close()
                    text = "\n\n".join(l.strip() for l in "".join(p.out).splitlines() if l.strip())
                    out_path = os.path.join(ch_dir, f"{n:0{width}d}.txt")
                    with open(out_path, "w", encoding="utf-8") as out:
                        out.write(text)
                    written.append(out_path)
                    idx.write(f"{n:0{width}d}\t{member}\t{len(text.split())}\t{text[:60]!r}\n")
        os.replace(tmp_index, final_index)
    except Exception:
        if os.path.exists(tmp_index):
            os.unlink(tmp_index)
        for p in written:
            if os.path.exists(p):
                os.unlink(p)
        raise
    print(json.dumps({"ok": True, "work_dir": real_work, "chapters": len(written), "index": final_index, "warnings": warnings}))


def natural_key(p: pathlib.Path) -> list[tuple[int, object]]:
    parts = re.split(r"(\d+)", p.stem)
    return [(0, int(tok)) if tok.isdigit() else (1, tok) for tok in parts if tok]


def cmd_renumber(args: argparse.Namespace) -> None:
    real_work = verify_workspace(args.work_dir, args.slug)
    ch_dir = pathlib.Path(real_work) / "chapters"
    leftovers = sorted(ch_dir.glob(".renum-*.tmp"))
    if leftovers:
        raise SystemExit(f"Found interrupted renumber leftovers in {ch_dir}: {[p.name for p in leftovers]}")
    index_path = pathlib.Path(real_work) / "INDEX.tsv"
    prior_members: dict[str, str] = {}
    if index_path.is_file():
        for line in index_path.read_text(encoding="utf-8").splitlines():
            cols = line.split("\t")
            if len(cols) >= 2:
                prior_members[cols[0]] = cols[1]
    files = sorted(ch_dir.glob("*.txt"), key=natural_key)
    width = max(3, len(str(len(files))))
    staged = []
    for n, src in enumerate(files, 1):
        base_stem = src.stem.split("-")[0]
        member = prior_members.get(src.stem) or prior_members.get(base_stem) or src.name
        tmp = ch_dir / f".renum-{n:0{width}d}.tmp"
        src.rename(tmp)
        staged.append((n, member, tmp, ch_dir / f"{n:0{width}d}.txt"))
    for _, _, tmp, dst in staged:
        tmp.rename(dst)
    tmp_index = pathlib.Path(real_work) / "INDEX.tsv.tmp"
    with open(tmp_index, "w", encoding="utf-8") as idx:
        for n, member, _, dst in staged:
            text = dst.read_text(encoding="utf-8")
            idx.write(f"{n:0{width}d}\t{member}\t{len(text.split())}\t{text[:60]!r}\n")
    os.replace(tmp_index, index_path)
    print(json.dumps({"ok": True, "work_dir": real_work, "chapters": len(staged), "width": width, "index": str(index_path)}))


def cmd_cleanup(args: argparse.Namespace) -> None:
    real_work = verify_workspace(args.work_dir, args.slug)
    shutil.rmtree(real_work)
    print(json.dumps({"ok": True, "removed": real_work}))


def main() -> None:
    parser = argparse.ArgumentParser(description="book-mirror workspace helper")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init")
    p_init.add_argument("--slug", required=True)
    p_init.add_argument("--resume", default="")
    p_init.set_defaults(fn=cmd_init)

    p_ext = sub.add_parser("extract-epub")
    p_ext.add_argument("--slug", required=True)
    p_ext.add_argument("--work-dir", required=True)
    p_ext.add_argument("--book", required=True)
    p_ext.set_defaults(fn=cmd_extract_epub)

    p_ren = sub.add_parser("renumber")
    p_ren.add_argument("--slug", required=True)
    p_ren.add_argument("--work-dir", required=True)
    p_ren.set_defaults(fn=cmd_renumber)

    p_clean = sub.add_parser("cleanup")
    p_clean.add_argument("--slug", required=True)
    p_clean.add_argument("--work-dir", required=True)
    p_clean.set_defaults(fn=cmd_cleanup)

    args = parser.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()

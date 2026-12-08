import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, scanSelection } from "../../../skills/brain-export/scripts/export-check.mjs";

describe("brain-export export-check", () => {
  test("flags private markers including empty readable_by, skips escaping symlinks, flags binaries, and --strict exits 1", () => {
    const root = mkdtempSync(join(tmpdir(), "be-check-"));
    const outside = mkdtempSync(join(tmpdir(), "be-out-"));
    try {
      mkdirSync(join(root, "notes"), { recursive: true });
      writeFileSync(join(root, "notes", "public.md"), "---\ntitle: Clean Note\nvisibility: public\n---\n# Public\nSafe summary.\n");
      writeFileSync(join(root, "notes", "restricted.md"), "---\ntitle: Restricted\nreadable_by: []\n---\n# Restricted\nInternal only.\n");
      writeFileSync(join(root, "notes", "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
      writeFileSync(join(outside, "secret.md"), "outside secret");
      symlinkSync(join(outside, "secret.md"), join(root, "notes", "escape.md"));

      const clean = scanSelection(root, ["notes/public.md"]);
      expect(clean.needs_review).toBe(false);
      expect(clean.private_markers).toEqual([]);
      expect(main(["--root", root, "--strict", "notes/public.md"])).toBe(0);

      const restricted = scanSelection(root, ["notes/restricted.md"]);
      expect(restricted.needs_review).toBe(true);
      expect(restricted.private_markers.length).toBe(1);
      expect(main(["--root", root, "--strict", "notes/restricted.md"])).toBe(1);

      const huge = join(root, "notes", "huge.txt");
      writeFileSync(huge, "");
      truncateSync(huge, 11 * 1024 * 1024);

      const folder = scanSelection(root, ["notes"]);
      expect(folder.needs_review).toBe(true);
      expect(folder.skipped_symlinks).toContain("notes/escape.md");
      expect(folder.binary_files).toContain("notes/blob.bin");
      expect(folder.oversized_files.some((e) => e.file === "notes/huge.txt" && e.bytes === 11 * 1024 * 1024)).toBe(true);
      expect(main(["--root", root, "--strict", "notes/huge.txt"])).toBe(1);

      // BOM + uniformly indented private frontmatter is still flagged
      writeFileSync(join(root, "notes", "bom-priv.md"), "\uFEFF---\n  title: Bom Private\n  visibility: private\n---\n# Secret\n");
      const bomScan = scanSelection(root, ["notes/bom-priv.md"]);
      expect(bomScan.needs_review).toBe(true);
      expect(bomScan.private_markers.length).toBe(1);
      expect(main(["--root", root, "--strict", "notes/bom-priv.md"])).toBe(1);

      // Remote image and companion URLs strip embedded userinfo
      const credPrefix = "user" + ":" + "pass" + "@";
      writeFileSync(
        join(root, "notes", "media.md"),
        "---\ntitle: Media\nvisibility: public\n---\n![pic](https://" + credPrefix + "cdn.example.com/a.png?sig=1)\n[Full size](https://" + credPrefix + "cdn.example.com/full.png?sig=2)\n",
      );
      const mediaScan = scanSelection(root, ["notes/media.md"]);
      expect(mediaScan.remote_images).toEqual(["https://cdn.example.com/a.png", "https://cdn.example.com/full.png"]);
      expect(JSON.stringify(mediaScan)).not.toContain("pass");

      // In-root symlinked parent dir is classified canonically against personal_paths
      mkdirSync(join(root, "private"), { recursive: true });
      writeFileSync(join(root, "private", "diary.md"), "---\ntitle: Diary\nvisibility: public\n---\n# Diary\n");
      symlinkSync(join(root, "private"), join(root, "alias-pub"));
      const aliasScan = scanSelection(root, ["alias-pub/diary.md"]);
      expect(aliasScan.needs_review).toBe(true);
      expect(aliasScan.personal_paths).toContain("private/diary.md");
      expect(main(["--root", root, "--strict", "alias-pub/diary.md"])).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

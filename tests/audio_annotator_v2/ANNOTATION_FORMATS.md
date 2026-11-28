# Multi-recording annotation interchange

`audio_annotatorv2.html` supports four formats for a virtual WAV/FLAC playlist:

| Format | Import time reference | Export | Fidelity |
| --- | --- | --- | --- |
| Raven Pro `*.selections.txt` / `.tsv` | `Begin File` + `File Offset (s)` for each row; otherwise Raven's global `Begin Time (s)` | Tab-delimited selection table with Raven's seven default columns first | Time/frequency, channel, Notes, source path when available, measured peak and arbitrary custom annotation fields; not internal tag colors/IDs |
| Audacity `*.txt` | Whole timeline, or filename-matched / explicitly chosen recording-local time | Whole timeline `.labels.txt`, or a ZIP with one local-time TXT per recording | Standard times/text; optional extended frequency lines; no channel/file identity or tag/style data |
| Audio Annotator JSON | Per-recording name and offset; legacy `meta.playlist` fallback | `.annotations.json` | Full editable metadata, source groups, tags, channel scope, Raven extras and offsets |
| Audio Annotator CSV | Same mapping as JSON | `.annotations.csv` with metadata row | Same marker fields as JSON; source grouping stored in metadata row, reversible spreadsheet-safety prefix |

Raven matching is by **unique case-insensitive basename**, with an unambiguous
extension-independent stem fallback for recordings converted between WAV and
FLAC. If the user imported just a subset of the sound files in a Raven table,
only the matched rows are considered; the dialog reports omitted filenames and
counts before anything changes. Duplicate ambiguous names are *not* guessed.
Raven's `File Offset (s)` is file-relative, whereas `Begin Time (s)` is relative
to the original sequence/sound window; the two cannot be treated as synonyms.
If File Offset is missing, the global time is usable only if it still lands in
the named recording in the currently loaded sequence. `End File`, when present,
guards selections that cross recording joins. Raven channels are one-based;
the annotator stores channel indices starting at zero. All-channel annotations
produce one Raven row per physical channel on export. Original paths are
retained for re-export when they still reference the matching audio filename,
but the browser cannot discover local absolute paths of newly opened files.
Raven/Audacity TXT readers accept UTF-8 (including BOM), UTF-16LE/BE with BOM,
and Windows, macOS or Unix line endings; invalid encoded input fails atomically.

Audacity TXT itself contains no recording identity, so the `Import` dialog
explicitly offers **Whole concatenated timeline** and every loaded recording.
It suggests a file only when the TXT filename uniquely identifies the audio,
e.g. `recording.wav.labels.txt` or `recording.labels.txt`. Per-recording export
splits selections at file boundaries to avoid local times extending outside a
recording. The ZIP is generated in-browser and stores uncompressed UTF-8 TXT
files. No extra library, server or file upload is involved.

JSON/CSV imports rebase to the current playlist by physical filename and local
offset; this supports reordered or subset recordings. Crossing a changed file
boundary is rejected to prevent mislabeling another audio file. Importing a
document with original source groups via **Replace** restores those groups and
their visibility; **Merge/Stack** apply the user-selected mode to the new set.
Every import is validated before applying an undoable operation.

## References

- Cornell Lab, [Raven Pro 1.4 User's Manual, Ch. 6](https://www.ravensoundsoftware.com/wp-content/uploads/2017/11/Raven14UsersManual.pdf) — defines `Begin File`, `End File`, `Begin Path`, `End Path`, and file-relative `File Offset`.
- Cornell Lab, [Error opening selection table](https://www.ravensoundsoftware.com/knowledge-base/error-opening-selection-table/) — Raven's default seven columns, ordered first; tab-separated rows with consistent field counts.
- Cornell Lab, [Measure start/end of sound files](https://www.ravensoundsoftware.com/knowledge-base/measure-begin-time-end-time-and-length-of-sound-files/) — global sequence times.
- Audacity, [Importing and Exporting Labels](https://manual.audacityteam.org/man/importing_and_exporting_labels.html) — tab-delimited labels and optional extended spectral data.

## Tests

```bash
node --test tests/audio_annotator_v2/annotation_formats_test.cjs

# Also validate against a genuine Raven Pro selection-table TXT, locally:
AUDIO_TEST_RAVEN=/path/to/recording.Table.1.selections.txt \
  node --test tests/audio_annotator_v2/annotation_formats_test.cjs

uv run --with playwright --with numpy --with soundfile \
  python tests/audio_annotator_v2/run.py --suite annotation_formats_browser
```

The real user's examples used for development were `20260408_090547.Table.1.selections.txt`
(682 rows), `20260412_084505.Table.1.selections.txt` (781 rows), and
`20260618_080058.Table.1.selections.txt` (280 rows). These private input
recordings/tables are deliberately **not** bundled in this repository.

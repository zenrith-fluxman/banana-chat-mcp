// What a sent file's name says, and how it is shown. The name comes from whoever sent the
// file, so nothing about it is trusted: it is only ever shown as text, and always in the
// form safeFileName gives it. No browser API here: the local MCP server on a member's
// computer (mcp-local/) uses the same rules.

export const MAX_FILE_NAME_CHARACTERS = 120;
const NAMELESS = "file";
const TAIL_KEPT = 24;               // a name cut short keeps its last characters: the true extension
const LONGEST_EXTENSION = 16;

// Control characters (Cc), invisible formatting ones (Cf: the bidirectional overrides that
// make "gpj.exe" read as "exe.jpg", zero-width marks), private-use ones, halves of
// characters, and line and paragraph separators.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/gu;
const REFUSED_BY_WINDOWS = /[<>:"|?*]/g;        // ":" would also name a hidden stream of another file
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i;


// The name as this app shows it and saves it: its last path part, on one line, without
// invisible characters, never starting or ending with a dot or a space (Windows drops
// those at the end, so "a.exe." would run), at most MAX_FILE_NAME_CHARACTERS long.
export function safeFileName(name) {
  const lastPart = String(name ?? "").normalize("NFC").split(/[/\\]/).filter((part) => part.trim()).at(-1) || "";
  const plain = lastPart
    .replace(INVISIBLE, "")
    .replace(REFUSED_BY_WINDOWS, "_")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .replace(WINDOWS_DEVICE, "_$&");

  return shortened(plain) || NAMELESS;
}


// Cut in the middle, by whole characters: the end, where the extension is, always stays.
function shortened(name) {
  const characters = [...name];

  if (characters.length <= MAX_FILE_NAME_CHARACTERS) return name;

  return [...characters.slice(0, MAX_FILE_NAME_CHARACTERS - TAIL_KEPT - 1), "…", ...characters.slice(-TAIL_KEPT)].join("");
}


// { stem: "trip notes", extension: ".pdf" }: drawn apart, so that a name in Hebrew never
// moves or hides the extension.
export function splitFileName(name) {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot) : "";

  if (extension.length < 2 || extension.length > LONGEST_EXTENSION) return { stem: name, extension: "" };

  return { stem: name.slice(0, dot), extension };
}


// "pdf" for "Trip notes.PDF", "" for a name without one.
export function extensionOf(name) {
  return splitFileName(name).extension.slice(1).toLowerCase();
}


// 0 -> "0 KB", 1300 -> "1 KB", 3355443 -> "3.2 MB".
export function fileSizeText(bytes) {
  const kilobytes = bytes / 1024;

  if (kilobytes < 1000) return `${bytes > 0 ? Math.max(1, Math.round(kilobytes)) : 0} KB`;

  const megabytes = kilobytes / 1024;

  // Just over 100 MB, the most a file may be, never reads as "100 MB".
  const whole = megabytes > 100 ? Math.ceil(megabytes) : Math.round(megabytes);

  return `${megabytes < 10 ? megabytes.toFixed(1) : whole} MB`;
}


// ---------- kinds of files ----------

const words = (text) => new Set(text.trim().split(/\s+/));

// Kinds that can run, or make a computer do something, when opened: asked about once
// before each download.
const RUNS_WHEN_OPENED = words(`
  exe msi msix msixbundle appx appxbundle appinstaller msp mst bat cmd com pif scr cpl gadget application
  ps1 ps1xml ps2 psc1 psd1 psm1 js jse mjs cjs vb vbe vbs ws wsc wsf wsh hta msc inf reg chm hlp dll sys drv ocx
  lnk url scf library-ms search-ms settingcontent-ms theme themepack diagcab xll iso img vhd vhdx
  dmg pkg mpkg app command tool workflow action osx terminal scpt scptd applescript webloc inetloc fileloc mobileconfig
  sh bash zsh csh ksh fish run elf deb rpm appimage flatpak flatpakref snap desktop
  jar jnlp class py pyc pyw pyz rb pl php lua apk apks xapk aab ipa crx xpi vsix
  html htm xhtml xht shtml mht mhtml svg svgz xml xsl xslt swf
  doc dot xls xlt ppt pot pps docm dotm xlsm xltm xlam xlsb pptm potm ppam ppsm sldm slk iqy one onepkg accdb accde mdb
`);

// The only types the audio player is ever given, by the file's extension (never by the type
// its sender claims).
const AUDIO_TYPES = {
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg",
  opus: "audio/ogg", flac: "audio/flac", weba: "audio/webm",
};

const ICONS = [
  ["🎵", words(`${Object.keys(AUDIO_TYPES).join(" ")} aiff aif wma amr mid midi`)],
  ["🖼️", words("jpg jpeg png gif webp heic heif bmp tif tiff ico raw dng psd")],
  ["🎬", words("mp4 mov m4v avi mkv webm wmv mpg mpeg 3gp")],
  ["📊", words("xlsx csv tsv ods numbers")],
  ["📽️", words("pptx odp key")],
  ["🗜️", words("zip rar 7z gz tgz bz2 xz tar")],
  ["📄", words("txt md pdf docx odt rtf pages log srt vtt epub json yaml yml")],
];


export function runsWhenOpened(name) {
  return RUNS_WHEN_OPENED.has(extensionOf(name));
}


// The type to play the file as, or "" when it is not a kind of audio on the list.
export function audioTypeOfName(name) {
  const extension = extensionOf(name);

  return Object.hasOwn(AUDIO_TYPES, extension) ? AUDIO_TYPES[extension] : "";
}


export function fileIcon(name) {
  if (runsWhenOpened(name)) return "⚙️";

  return ICONS.find(([, extensions]) => extensions.has(extensionOf(name)))?.[0] || "📎";
}

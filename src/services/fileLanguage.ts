export const markdownPath = /\.(?:md|markdown|mdown|mkd|mkdn|mdwn)$/i;

const languages = new Map<string, string>();
for (const [language, extensions] of Object.entries({
  c: "c h inc", cpp: "cpp cxx cc c++ hpp hh hxx h++ ipp inl tpp", rust: "rs", python: "py pyw pyi",
  bash: "sh bash zsh ksh", powershell: "ps1 psm1", json: "json", jsonc: "jsonc", yaml: "yaml yml",
  toml: "toml", cmake: "cmake", make: "mk mak", asm: "s asm a51", ld: "ld lds icf sct",
  dts: "dts dtsi overlay", kconfig: "kconfig defconfig",
  ini: "ini cfg conf properties env", javascript: "js jsx mjs cjs", typescript: "ts tsx",
  html: "htm html", xml: "xml ewp eww uvprojx uvoptx", svg: "svg", css: "css", go: "go",
  java: "java", lua: "lua", sql: "sql", diff: "diff patch", verilog: "v sv vh svh",
})) {
  for (const extension of extensions.split(" ")) languages.set(extension, language);
}

export function fileLanguage(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  if (markdownPath.test(name)) return "markdown";
  if (/^(?:gnu|bsd)?makefile(?:\..*)?$/i.test(name)) return "make";
  if (/^cmakelists\.txt$/i.test(name)) return "cmake";
  if (/^kconfig(?:\..*)?$/i.test(name) || /(?:^|[_.-])defconfig$/i.test(name) || /^\.config$/i.test(name)) {
    return "kconfig";
  }
  if (/\.[CH]$/.test(name)) return "cpp";
  return languages.get(name.match(/\.([^.]+)$/)?.[1].toLowerCase() ?? "") ?? "text";
}

/**
 * Shared Assembly & Linker Script vocabulary and helpers used consistently across:
 * - CodeMirror StreamLanguage grammars (`embeddedLanguages.ts`)
 * - Unified Ctrl+Hover / Ctrl+Click / Shift+F12 filtering (`codeInteractions.ts`, `references.ts`)
 * - C/C++ inline-assembly & single-line ASM/LD tokenizing (`syntaxHighlight.ts`)
 * - Web-preview fallback symbol/peek lookup (`phase2Fallback.ts`)
 */

export function isAsmLang(lang: string): boolean {
  return /^(?:asm|s|a51|armasm|gas)$/i.test(lang.trim());
}

export function isLinkerLang(lang: string): boolean {
  return /^(?:ld|lds|linker|icf|sct)$/i.test(lang.trim());
}

export function isAsmPath(path: string): boolean {
  return /\.(?:s|asm|a51)$/i.test(path.trim());
}

export function isLinkerPath(path: string): boolean {
  return /\.(?:ld|lds|icf|sct)$/i.test(path.trim());
}

/** GAS / ELF file-local label (`.Lenter_main`, `.Lbss_loop`, `.L0`). */
export function isAsmLocalLabel(word: string): boolean {
  return /^\.L[A-Za-z0-9_.$]+$/.test(word);
}

export const ASM_REGISTERS = new Set([
  // ARM / Thumb / Cortex-M core & special registers
  "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
  "sp", "lr", "pc", "fp", "ip", "sb", "sl",
  "cpsr", "spsr", "apsr", "ipsr", "epsr", "xpsr", "msp", "psp", "primask", "faultmask", "basepri", "basepri_max", "control", "fpscr",
  // AArch64 special
  "xzr", "wzr", "wsp",
  // RISC-V integer & CSR registers
  "zero", "ra", "gp", "tp",
  "t0", "t1", "t2", "t3", "t4", "t5", "t6",
  "a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7",
  "s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11",
  "mstatus", "misa", "mie", "mtvec", "mscratch", "mepc", "mcause", "mtval", "mip", "mhartid",
  "sstatus", "sie", "stvec", "sscratch", "sepc", "scause", "stval", "sip", "satp",
  // x86 / x64
  "eax", "ebx", "ecx", "edx", "esi", "edi", "esp", "ebp", "eip",
  "rax", "rbx", "rcx", "rdx", "rsi", "rdi", "rsp", "rbp", "rip",
  "ax", "bx", "cx", "dx", "si", "di", "bp",
  "al", "bl", "cl", "dl", "ah", "bh", "ch", "dh", "sil", "dil", "spl", "bpl",
  "cs", "ds", "es", "fs", "gs", "ss",
  "r8d", "r9d", "r10d", "r11d", "r12d", "r13d", "r14d", "r15d",
  "r8w", "r9w", "r10w", "r11w", "r12w", "r13w", "r14w", "r15w",
  "r8b", "r9b", "r10b", "r11b", "r12b", "r13b", "r14b", "r15b",
  // 8051
  "acc", "dptr", "psw", "dpl", "dph",
]);

const ASM_REG_RE =
  /^(?:[sdxfw](?:[0-9]|[12][0-9]|3[01])|[qpc](?:[0-9]|1[0-5])|cr(?:[0-9]|1[0-5])|r(?:[0-9]|1[0-5])|[xyz]mm(?:[0-9]|[12][0-9]|3[01]))$/i;

export function isAsmRegister(word: string): boolean {
  const lower = word.toLowerCase();
  return ASM_REGISTERS.has(lower) || ASM_REG_RE.test(lower);
}

export const ASM_INTEL_SIZE_QUALIFIERS = new Set([
  "byte", "word", "dword", "qword", "xmmword", "ymmword", "ptr", "offset", "near", "far",
]);

export const ASM_KEIL_DIRECTIVES = new Set([
  "area", "export", "import", "extern", "global", "proc", "endp", "entry", "end", "equ",
  "dcd", "dcdu", "dcw", "dcwu", "dcb", "dcq", "dcqu", "dcfd", "dcfs", "dci",
  "space", "fill", "align", "preserve8", "require8",
  "thumb", "arm", "code", "code16", "code32", "data", "readonly", "readwrite", "noinit",
  "macro", "mend", "if", "else", "elif", "endif", "include", "get", "incbin", "ltorg", "pool",
  "rn", "cn", "cp", "rlist", "lcla", "lcll", "lcls", "gbla", "gbll", "gbls", "seta", "setl", "sets",
  "assert", "info", "opt", "ttl", "subt", "map", "field", "weak", "keep", "alias", "frame",
  "function", "endfunc", "thumb_func",
  "org", "db", "dw", "ds", "cseg", "dseg", "bseg", "xseg", "using", "public", "extrn", "segment", "rseg",
]);

export const ASM_MNEMONIC_BASE = new Set([
  // ARM / Thumb / Cortex-M
  "mov", "movs", "movw", "movt", "mvn", "mvns", "add", "adds", "adc", "adcs", "adr", "sub", "subs", "sbc", "sbcs", "rsb", "rsbs",
  "mul", "muls", "mla", "mls", "umull", "smull", "umlal", "smlal", "udiv", "sdiv",
  "and", "ands", "orr", "orrs", "orn", "eor", "eors", "bic", "bics", "tst", "teq", "cmp", "cmn",
  "lsl", "lsls", "lsr", "lsrs", "asr", "asrs", "ror", "rors", "rrx",
  "ldr", "ldrb", "ldrh", "ldrsb", "ldrsh", "ldrd", "ldrex", "ldrexb", "ldrexh", "ldm", "ldmia", "ldmdb", "ldmfd", "ldmea",
  "str", "strb", "strh", "strd", "strex", "strexb", "strexh", "stm", "stmia", "stmdb", "stmfd", "stmea",
  "push", "pop", "b", "bl", "bx", "blx", "cbz", "cbnz", "tbb", "tbh",
  "it", "ite", "itt", "itee", "itte", "itet", "ittt", "iteee", "ittee", "itete", "itttt",
  "svc", "bkpt", "nop", "wfi", "wfe", "sev", "yield", "dsb", "dmb", "isb", "clrex", "cpsid", "cpsie", "mrs", "msr", "mcr", "mrc",
  "uxtb", "uxth", "sxtb", "sxth", "rev", "rev16", "revsh", "rbit", "clz", "bfi", "bfc", "ubfx", "sbfx", "ssat", "usat",
  "vmov", "vldr", "vstr", "vpush", "vpop", "vadd", "vsub", "vmul", "vdiv", "vmla", "vmls", "vfma", "vfms",
  "vabs", "vneg", "vsqrt", "vcmp", "vcmpe", "vcvt", "vmrs", "vmsr", "vldmia", "vstmia", "vldmdb", "vstmdb", "vld1", "vst1",
  // RISC-V
  "lui", "auipc", "jal", "jalr", "beq", "bne", "blt", "bge", "bltu", "bgeu",
  "lb", "lh", "lw", "ld", "lbu", "lhu", "lwu", "sb", "sh", "sw", "sd",
  "addi", "slti", "sltiu", "xori", "ori", "andi", "slli", "srli", "srai",
  "slt", "sltu", "xor", "sll", "srl", "sra", "or", "fence", "ecall", "ebreak",
  "csrrw", "csrrs", "csrrc", "csrrwi", "csrrsi", "csrrci", "csrr", "csrw", "csrs", "csrc",
  "mret", "sret", "uret", "ret", "call", "tail", "li", "la", "mv", "not", "neg", "j", "jr", "beqz", "bnez", "blez", "bgez", "bltz", "bgtz",
  // x86 / x64
  "movb", "movl", "movq", "movzx", "movsx", "movsxd", "lea", "leal", "leaq",
  "xchg", "cmpxchg", "lock", "rep", "repz", "repnz", "stosb", "movsb",
  "addl", "addq", "subl", "subq", "andl", "andq", "orl", "orq", "xorl", "xorq",
  "shl", "shr", "sar", "rol", "imul", "idiv", "cdq", "cqo",
  "test", "testl", "testq", "cmpl", "cmpq", "sete", "setne", "cmove", "cmovne",
  "pushl", "pushq", "popl", "popq", "leave", "retq",
  "cpuid", "rdtsc", "rdmsr", "wrmsr", "mfence", "lfence", "sfence", "pause",
  "cli", "sti", "hlt", "iret", "iretq", "syscall", "sysret", "int",
  "inb", "outb", "inw", "outw", "inl", "outl",
  // 8051
  "movx", "movc", "addc", "subb", "inc", "dec", "da", "anl", "xrl", "clr", "cpl", "rl", "rlc", "rr", "rrc", "swap",
  "acall", "lcall", "reti", "ajmp", "ljmp", "sjmp", "jmp", "jz", "jnz", "jc", "jnc", "jb", "jnb", "jbc", "cjne", "djnz", "setb",
]);

const ARM_COND_MNEMONIC_RE =
  /^(?:b|bl|bx|blx|mov|mvn|add|adc|sub|sbc|rsb|and|orr|eor|bic|cmp|cmn|tst|ldr[bh]?|str[bh]?|ldm(?:ia|db)?|stm(?:ia|db)?|push|pop|nop)(?:eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al)?(?:\.[wn])?$/i;

const VFP_TYPED_RE =
  /^(?:v(?:mov|ldr|str|add|sub|mul|div|mla|mls|fma|fms|abs|neg|sqrt|cmpe?|cvt|ld[1-4]|st[1-4]|dup|ext|zip|uzp|trn|shl|shr|max|min))\.(?:[fisu](?:8|16|32|64)|8|16|32|64)(?:\.[fisu](?:8|16|32|64))?$/i;

const RISCV_COMPRESSED_RE =
  /^c\.(?:addi(?:16sp|4spn)?|add|sub|and|or|xor|slli|srli|srai|li|lui|mv|lw(?:sp)?|ld(?:sp)?|sw(?:sp)?|sd(?:sp)?|j|jal|jr|jalr|beqz|bnez|ebreak|nop|ret)$/i;

const BRANCH_MNEMONIC_RE =
  /^(?:(?:b|bl|bx|blx)(?:eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al)?(?:\.[wn])?|cbn?z|tbb|tbh|j|jr|jalr?|call|tail|beq|bne|bltu?|bgeu?|beqz|bnez|blez|bgez|bltz|bgtz|c\.(?:j|jalr?|jr|beqz|bnez)|jmp|je|jne|jz|jnz|jg|jge|jl|jle|ja|jae|jb|jbe|jc|jnc|acall|lcall|ajmp|ljmp|sjmp|djnz|cjne)$/i;

export function isAsmBranchMnemonic(word: string): boolean {
  return BRANCH_MNEMONIC_RE.test(word);
}

export function isAsmMnemonic(word: string): boolean {
  const lower = word.toLowerCase();
  if (ASM_MNEMONIC_BASE.has(lower)) return true;
  if (ARM_COND_MNEMONIC_RE.test(lower)) return true;
  if (VFP_TYPED_RE.test(lower)) return true;
  if (RISCV_COMPRESSED_RE.test(lower)) return true;
  const dotIdx = lower.indexOf(".");
  if (dotIdx > 0) {
    const base = lower.slice(0, dotIdx);
    const suffix = lower.slice(dotIdx + 1);
    if ((suffix === "w" || suffix === "n") && ASM_MNEMONIC_BASE.has(base)) {
      return true;
    }
  }
  return false;
}

export const LD_KEYWORDS = new Set([
  "memory", "sections", "entry", "output_format", "output_arch", "search_dir", "startup", "input", "group",
  "include", "phdrs", "version", "at", "noload", "dsect", "copy", "info", "overlay", "discard", "common",
  "nocrossrefs", "extern", "force_common_allocation", "inhibit_common_allocation",
  // IAR ICF
  "define", "symbol", "region", "block", "place", "in", "address", "initialize", "by", "manually",
  "do", "not", "with", "alignment", "fixed", "order", "export", "check", "that", "if", "else", "from", "to", "size",
  // Keil Scatter
  "any", "first", "last", "empty", "uninit", "pi", "nocompress", "zeropad", "absolute", "vector_table", "align",
]);

export const LD_BUILTINS = new Set([
  "origin", "org", "length", "len", "sizeof", "addr", "loadaddr", "align", "defined", "absolute", "keep",
  "sort", "sort_by_name", "sort_by_alignment", "sort_by_init_priority", "fill", "byte", "short",
  "long", "quad", "provide", "provide_hidden", "assert", "min", "max", "log2ceil", "next",
  "segment_start", "data_segment_align", "data_segment_end", "mem", "size", "start", "end",
  "section", "readonly", "readwrite", "zeroinit", "object",
]);

export function isNonNavAsmWord(word: string): boolean {
  const lower = word.toLowerCase();
  return (
    isAsmRegister(lower) ||
    ASM_KEIL_DIRECTIVES.has(lower) ||
    isAsmMnemonic(lower) ||
    ASM_INTEL_SIZE_QUALIFIERS.has(lower)
  );
}

export function isNonNavLinkerWord(word: string): boolean {
  const lower = word.toLowerCase();
  return (
    LD_KEYWORDS.has(lower) ||
    LD_BUILTINS.has(lower) ||
    /^(?:r?w?x?|xrw|rx|rw|!w|!x)$/i.test(word)
  );
}

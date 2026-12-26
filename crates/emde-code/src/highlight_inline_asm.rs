use crate::highlight::HighlightSpan;
use std::collections::HashSet;

#[derive(Debug, Clone)]
pub(crate) struct BareAsmBlock {
    pub(crate) body_open_brace: usize,
    pub(crate) body_close_brace: usize,
}

#[inline]
fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

#[inline]
fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

pub(crate) fn is_asm_register(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        // ARM / Cortex-M core & special registers
        "r0" | "r1" | "r2" | "r3" | "r4" | "r5" | "r6" | "r7"
            | "r8" | "r9" | "r10" | "r11" | "r12" | "r13" | "r14" | "r15"
            | "sp" | "lr" | "pc" | "fp" | "ip" | "sb" | "sl"
            | "cpsr" | "spsr" | "apsr" | "ipsr" | "epsr" | "xpsr"
            | "msp" | "psp" | "primask" | "faultmask" | "basepri" | "basepri_max" | "control" | "fpscr"
            // AArch64 special
            | "xzr" | "wzr" | "wsp"
            // RISC-V integer & CSR registers
            | "zero" | "ra" | "gp" | "tp"
            | "t0" | "t1" | "t2" | "t3" | "t4" | "t5" | "t6"
            | "a0" | "a1" | "a2" | "a3" | "a4" | "a5" | "a6" | "a7"
            | "s0" | "s1" | "s2" | "s3" | "s4" | "s5" | "s6" | "s7" | "s8" | "s9" | "s10" | "s11"
            | "mstatus" | "misa" | "mie" | "mtvec" | "mscratch" | "mepc" | "mcause" | "mtval" | "mip" | "mhartid"
            | "sstatus" | "sie" | "stvec" | "sscratch" | "sepc" | "scause" | "stval" | "sip" | "satp"
            // x86 / x64
            | "eax" | "ebx" | "ecx" | "edx" | "esi" | "edi" | "esp" | "ebp" | "eip"
            | "rax" | "rbx" | "rcx" | "rdx" | "rsi" | "rdi" | "rsp" | "rbp" | "rip"
            | "ax" | "bx" | "cx" | "dx" | "si" | "di" | "bp"
            | "al" | "bl" | "cl" | "dl" | "ah" | "bh" | "ch" | "dh" | "sil" | "dil" | "spl" | "bpl"
            | "cs" | "ds" | "es" | "fs" | "gs" | "ss"
            | "r8d" | "r9d" | "r10d" | "r11d" | "r12d" | "r13d" | "r14d" | "r15d"
            | "r8w" | "r9w" | "r10w" | "r11w" | "r12w" | "r13w" | "r14w" | "r15w"
            | "r8b" | "r9b" | "r10b" | "r11b" | "r12b" | "r13b" | "r14b" | "r15b"
            // 8051
            | "acc" | "dptr" | "psw" | "dpl" | "dph"
    ) {
        return true;
    }
    let bytes = lower.as_bytes();
    if bytes.len() >= 2 && bytes.len() <= 3 {
        let prefix = bytes[0];
        if matches!(prefix, b's' | b'd' | b'q' | b'x' | b'w' | b'f' | b'p' | b'c') {
            if let Ok(n) = lower[1..].parse::<u8>() {
                return match prefix {
                    b'p' | b'c' => n <= 15,
                    b'q' => n <= 15,
                    _ => n <= 31,
                };
            }
        }
    }
    if let Some(rest) = lower.strip_prefix("cr") {
        if let Ok(n) = rest.parse::<u8>() {
            return n <= 15;
        }
    }
    if let Some(rest) = lower
        .strip_prefix("xmm")
        .or_else(|| lower.strip_prefix("ymm"))
        .or_else(|| lower.strip_prefix("zmm"))
    {
        if let Ok(n) = rest.parse::<u8>() {
            return n <= 31;
        }
    }
    false
}

fn is_intel_size_qualifier(lower: &str) -> bool {
    matches!(
        lower,
        "byte" | "word" | "dword" | "qword" | "xmmword" | "ymmword" | "ptr" | "offset" | "near" | "far"
    )
}

fn is_keil_directive(lower: &str) -> bool {
    matches!(
        lower,
        "area" | "export" | "import" | "extern" | "global" | "proc" | "endp" | "entry" | "end"
            | "equ" | "dcd" | "dcdu" | "dcw" | "dcwu" | "dcb" | "dcq" | "dcqu" | "dcfd" | "dcfs"
            | "space" | "fill" | "align" | "preserve8" | "require8" | "thumb" | "arm" | "code"
            | "data" | "readonly" | "readwrite" | "noinit" | "macro" | "mend" | "ltorg" | "pool"
            | "rn" | "cn" | "cp" | "lcla" | "gbla" | "seta" | "include" | "get" | "incbin"
    )
}

fn is_branch_mnemonic(lower: &str) -> bool {
    let base = lower.split('.').next().unwrap_or(lower);
    if matches!(
        base,
        "b" | "bl" | "bx" | "blx" | "cbz" | "cbnz" | "tbb" | "tbh"
            | "j" | "jr" | "jal" | "jalr" | "call" | "tail"
            | "beq" | "bne" | "blt" | "bge" | "bltu" | "bgeu" | "beqz" | "bnez" | "blez" | "bgez" | "bltz" | "bgtz"
            | "jmp" | "je" | "jne" | "jz" | "jnz" | "jg" | "jge" | "jl" | "jle" | "ja" | "jae" | "jb" | "jbe" | "jc" | "jnc"
            | "acall" | "lcall" | "ajmp" | "ljmp" | "sjmp" | "djnz" | "cjne"
    ) {
        return true;
    }
    if lower.starts_with("c.") {
        return matches!(lower, "c.j" | "c.jal" | "c.jr" | "c.jalr" | "c.beqz" | "c.bnez");
    }
    // ARM conditional branch: b{cond} / bl{cond}
    for prefix in ["blx", "bx", "bl", "b"] {
        if let Some(cond) = base.strip_prefix(prefix) {
            if matches!(
                cond,
                "eq" | "ne" | "cs" | "hs" | "cc" | "lo" | "mi" | "pl" | "vs" | "vc" | "hi" | "ls" | "ge" | "lt" | "gt" | "le" | "al"
            ) {
                return true;
            }
        }
    }
    false
}

pub(crate) fn is_asm_mnemonic(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    if is_branch_mnemonic(&lower) {
        return true;
    }
    // RISC-V compressed instructions (`c.addi`, `c.lw`, ...)
    if let Some(rest) = lower.strip_prefix("c.") {
        if matches!(
            rest,
            "addi" | "addi16sp" | "addi4spn" | "add" | "sub" | "and" | "or" | "xor"
                | "slli" | "srli" | "srai" | "li" | "lui" | "mv" | "lw" | "ld" | "sw" | "sd"
                | "lwsp" | "ldsp" | "swsp" | "sdsp" | "ebreak" | "nop" | "ret"
        ) {
            return true;
        }
    }
    // Strip ARM `.w`/`.n`/VFP typed suffixes (`.f32`, `.f64`, `.i32`, `.s32`, `.u32`, `.32`, `.64`)
    let base = lower.split('.').next().unwrap_or(&lower);
    if matches!(
        base,
        // ARM / Thumb / Cortex-M
        "mov" | "movs" | "movw" | "movt" | "mvn" | "mvns"
            | "add" | "adds" | "adc" | "adcs" | "adr" | "sub" | "subs" | "sbc" | "sbcs" | "rsb" | "rsbs"
            | "mul" | "muls" | "mla" | "mls" | "umull" | "smull" | "umlal" | "smlal" | "udiv" | "sdiv"
            | "and" | "ands" | "orr" | "orrs" | "orn" | "eor" | "eors" | "bic" | "bics" | "tst" | "teq" | "cmp" | "cmn"
            | "lsl" | "lsls" | "lsr" | "lsrs" | "asr" | "asrs" | "ror" | "rors" | "rrx"
            | "ldr" | "ldrb" | "ldrh" | "ldrsb" | "ldrsh" | "ldrd" | "ldrex" | "ldrexb" | "ldrexh"
            | "ldm" | "ldmia" | "ldmdb" | "ldmfd" | "ldmea"
            | "str" | "strb" | "strh" | "strd" | "strex" | "strexb" | "strexh"
            | "stm" | "stmia" | "stmdb" | "stmfd" | "stmea"
            | "push" | "pop" | "svc" | "bkpt" | "nop" | "wfi" | "wfe" | "sev" | "yield"
            | "dsb" | "dmb" | "isb" | "clrex" | "cpsid" | "cpsie" | "mrs" | "msr" | "mcr" | "mrc"
            | "uxtb" | "uxth" | "sxtb" | "sxth" | "rev" | "rev16" | "revsh" | "rbit" | "clz" | "bfi" | "bfc" | "ubfx" | "sbfx" | "ssat" | "usat"
            | "it" | "ite" | "itt" | "itee" | "itte" | "itet" | "ittt" | "iteee" | "ittee" | "itete" | "itttt"
            | "vmov" | "vldr" | "vstr" | "vpush" | "vpop" | "vadd" | "vsub" | "vmul" | "vdiv" | "vmla" | "vmls"
            | "vfma" | "vfms" | "vabs" | "vneg" | "vsqrt" | "vcmp" | "vcmpe" | "vcvt" | "vmrs" | "vmsr"
            | "vldmia" | "vstmia" | "vldmdb" | "vstmdb" | "vld1" | "vst1"
            // RISC-V
            | "lui" | "auipc" | "lb" | "lh" | "lw" | "ld" | "lbu" | "lhu" | "lwu" | "sb" | "sh" | "sw" | "sd"
            | "addi" | "slti" | "sltiu" | "xori" | "ori" | "andi" | "slli" | "srli" | "srai"
            | "slt" | "sltu" | "xor" | "sll" | "srl" | "sra" | "or" | "fence" | "ecall" | "ebreak"
            | "csrrw" | "csrrs" | "csrrc" | "csrrwi" | "csrrsi" | "csrrci" | "csrr" | "csrw" | "csrs" | "csrc"
            | "mret" | "sret" | "uret" | "ret" | "li" | "la" | "mv" | "not" | "neg"
            // x86 / x64
            | "movb" | "movl" | "movq" | "movzx" | "movsx" | "movsxd" | "lea" | "leal" | "leaq"
            | "xchg" | "cmpxchg" | "lock" | "rep" | "repz" | "repnz" | "stosb" | "movsb"
            | "addl" | "addq" | "subl" | "subq" | "andl" | "andq" | "orl" | "orq" | "xorl" | "xorq"
            | "shl" | "shr" | "sar" | "rol" | "imul" | "idiv" | "cdq" | "cqo"
            | "test" | "testl" | "testq" | "cmpl" | "cmpq" | "sete" | "setne" | "cmove" | "cmovne"
            | "pushl" | "pushq" | "popl" | "popq" | "leave" | "retq"
            | "cpuid" | "rdtsc" | "rdmsr" | "wrmsr" | "mfence" | "lfence" | "sfence" | "pause"
            | "cli" | "sti" | "hlt" | "iret" | "iretq" | "syscall" | "sysret" | "int"
            | "inb" | "outb" | "inw" | "outw" | "inl" | "outl"
            // 8051
            | "movx" | "movc" | "addc" | "subb" | "inc" | "dec" | "da" | "anl" | "xrl"
            | "clr" | "cpl" | "rl" | "rlc" | "rr" | "rrc" | "swap" | "reti" | "setb"
    ) {
        return true;
    }

    // ARM conditional execution suffixes (e.g. `movne`, `addeq`, `ldrlt`, `stmdbne`)
    for stem in [
        "mov", "mvn", "add", "adc", "sub", "sbc", "rsb", "and", "orr", "eor", "bic", "cmp",
        "cmn", "tst", "ldr", "ldrb", "ldrh", "str", "strb", "strh", "ldmia", "ldmdb", "stmia",
        "stmdb", "push", "pop", "nop",
    ] {
        if let Some(cond) = base.strip_prefix(stem) {
            if matches!(
                cond,
                "eq" | "ne" | "cs" | "hs" | "cc" | "lo" | "mi" | "pl" | "vs" | "vc" | "hi" | "ls" | "ge" | "lt" | "gt" | "le" | "al"
            ) {
                return true;
            }
        }
    }
    false
}

fn is_upper_const(word: &str) -> bool {
    let bytes = word.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_uppercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
}

/// Sub-highlight the interior of a GCC/Clang/CMSIS/IAR inline-assembly template string literal
/// (e.g. `"mrs %0, primask\n\t"`), preserving outer quotes as `"string"` and tokenizing
/// instructions, registers, GCC `%0`/`%[name]` operands, immediates, labels, and `\n\t` escapes.
pub(crate) fn emit_inline_asm_string_spans(
    source: &[u8],
    start_byte: usize,
    end_byte: usize,
    out: &mut Vec<HighlightSpan>,
) {
    if end_byte <= start_byte + 1 || end_byte > source.len() {
        return;
    }
    // Locate opening quote (allowing optional prefix like L"..." or u8"...")
    let Some(open_rel) = source[start_byte..end_byte].iter().position(|&b| b == b'"') else {
        out.push(HighlightSpan::plain(start_byte, end_byte, "string"));
        return;
    };
    let open_quote = start_byte + open_rel;
    let close_quote = if source[end_byte - 1] == b'"' && end_byte - 1 > open_quote {
        end_byte - 1
    } else {
        end_byte
    };

    // Emit opening quote (+ prefix if any)
    out.push(HighlightSpan::plain(start_byte, open_quote + 1, "string"));

    let mut i = open_quote + 1;
    let mut stmt_start = true;
    let mut in_branch_stmt = false;

    while i < close_quote {
        let b = source[i];

        if b.is_ascii_whitespace() {
            if b == b'\n' || b == b'\r' {
                stmt_start = true;
                in_branch_stmt = false;
            }
            i += 1;
            continue;
        }

        // Escape sequence inside C string (`\n`, `\t`, `\r`, `\\`, `\"`)
        if b == b'\\' && i + 1 < close_quote {
            let next = source[i + 1];
            out.push(HighlightSpan::plain(i, i + 2, "operator"));
            if matches!(next, b'n' | b'r') {
                stmt_start = true;
                in_branch_stmt = false;
            }
            i += 2;
            continue;
        }

        // Block comment inside inline asm string
        if b == b'/' && i + 1 < close_quote && source[i + 1] == b'*' {
            let start = i;
            i += 2;
            while i + 1 < close_quote && !(source[i] == b'*' && source[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(close_quote);
            out.push(HighlightSpan::plain(start, i, "comment"));
            continue;
        }

        // Line comment (`//` or `@`) until `\n` escape or real newline
        if (b == b'/' && i + 1 < close_quote && source[i + 1] == b'/') || b == b'@' {
            let start = i;
            while i < close_quote {
                if source[i] == b'\n' || (source[i] == b'\\' && i + 1 < close_quote && source[i + 1] == b'n') {
                    break;
                }
                i += 1;
            }
            out.push(HighlightSpan::plain(start, i, "comment"));
            continue;
        }

        // GCC operand placeholders & AT&T registers: `%%eax`, `%%r0`, `%[name]`, `%l[lbl]`, `%0`, `%=`, `%c0`, `%hi`, `%function`
        if b == b'%' {
            let start = i;
            if i + 1 < close_quote && source[i + 1] == b'%' {
                i += 2;
                let reg_start = i;
                while i < close_quote && is_ident_continue(source[i]) {
                    i += 1;
                }
                let kind = if i > reg_start {
                    let reg = std::str::from_utf8(&source[reg_start..i]).unwrap_or("");
                    if is_asm_register(reg) {
                        "parameter"
                    } else {
                        "preproc"
                    }
                } else {
                    "operator"
                };
                out.push(HighlightSpan::plain(start, i, kind));
                stmt_start = false;
                continue;
            }
            if i + 1 < close_quote {
                let n1 = source[i + 1];
                if n1 == b'=' {
                    out.push(HighlightSpan::plain(start, i + 2, "preproc"));
                    i += 2;
                    stmt_start = false;
                    continue;
                }
                if n1 == b'[' {
                    i += 2;
                    while i < close_quote && source[i] != b']' {
                        i += 1;
                    }
                    if i < close_quote && source[i] == b']' {
                        i += 1;
                    }
                    out.push(HighlightSpan::plain(start, i, "preproc"));
                    stmt_start = false;
                    continue;
                }
                if n1.is_ascii_digit() {
                    i += 2;
                    while i < close_quote && source[i].is_ascii_digit() {
                        i += 1;
                    }
                    out.push(HighlightSpan::plain(start, i, "preproc"));
                    stmt_start = false;
                    continue;
                }
                if n1.is_ascii_alphabetic() {
                    // Modifier + `[name]` (`%l[zero_lbl]`) or modifier + digit (`%c0`, `%w0`) or `%hi` / `%function`
                    if i + 2 < close_quote && source[i + 2] == b'[' {
                        i += 3;
                        while i < close_quote && source[i] != b']' {
                            i += 1;
                        }
                        if i < close_quote && source[i] == b']' {
                            i += 1;
                        }
                        out.push(HighlightSpan::plain(start, i, "preproc"));
                        stmt_start = false;
                        continue;
                    }
                    if i + 2 < close_quote && source[i + 2].is_ascii_digit() {
                        i += 3;
                        while i < close_quote && source[i].is_ascii_digit() {
                            i += 1;
                        }
                        out.push(HighlightSpan::plain(start, i, "preproc"));
                        stmt_start = false;
                        continue;
                    }
                    i += 2;
                    while i < close_quote && is_ident_continue(source[i]) {
                        i += 1;
                    }
                    let word = std::str::from_utf8(&source[start + 1..i]).unwrap_or("");
                    let kind = if matches!(
                        word.to_ascii_lowercase().as_str(),
                        "function" | "object" | "progbits" | "nobits" | "tls_object" | "common" | "notype"
                    ) {
                        "builtin-type"
                    } else if is_asm_register(word) {
                        "parameter"
                    } else {
                        "preproc"
                    };
                    out.push(HighlightSpan::plain(start, i, kind));
                    stmt_start = false;
                    continue;
                }
            }
        }

        // GAS directive (`.syntax`, `.word`, `.align`, `.thumb`, `.Lloop:`)
        if b == b'.' && i + 1 < close_quote && is_ident_start(source[i + 1]) {
            let start = i;
            i += 1;
            while i < close_quote && (is_ident_continue(source[i]) || source[i] == b'.') {
                i += 1;
            }
            if i < close_quote && source[i] == b':' {
                i += 1;
                out.push(HighlightSpan::plain(start, i, "function"));
                stmt_start = true;
                in_branch_stmt = false;
            } else {
                out.push(HighlightSpan::plain(start, i, "preproc"));
                stmt_start = false;
            }
            continue;
        }

        // Numeric local label (`1:`), forward/backward branch ref (`1b`, `2f`), or numeric immediate (`#0x20`, `$16`, `=0xE000ED00`, `0xFF`, `16`)
        let is_prefixed_num = matches!(b, b'#' | b'$' | b'=')
            && i + 1 < close_quote
            && (source[i + 1].is_ascii_digit()
                || (source[i + 1] == b'-'
                    && i + 2 < close_quote
                    && source[i + 2].is_ascii_digit()));
        if b.is_ascii_digit() || is_prefixed_num {
            let start = i;
            if matches!(b, b'#' | b'$' | b'=') {
                i += 1;
                if i < close_quote && source[i] == b'-' {
                    i += 1;
                }
            }
            while i < close_quote && (source[i].is_ascii_alphanumeric() || source[i] == b'_') {
                i += 1;
            }
            if stmt_start && b.is_ascii_digit() && i < close_quote && source[i] == b':' {
                i += 1;
                out.push(HighlightSpan::plain(start, i, "function"));
                stmt_start = true;
                in_branch_stmt = false;
                continue;
            }
            let tok = std::str::from_utf8(&source[start..i]).unwrap_or("");
            let is_local_ref = in_branch_stmt
                && b.is_ascii_digit()
                && tok.len() >= 2
                && matches!(tok.as_bytes()[tok.len() - 1], b'b' | b'f' | b'B' | b'F')
                && tok[..tok.len() - 1].bytes().all(|d| d.is_ascii_digit());
            out.push(HighlightSpan::with_role(
                start,
                i,
                if is_local_ref { "function" } else { "number" },
                if is_local_ref { None } else { Some("number") },
            ));
            stmt_start = false;
            continue;
        }

        // Word token (mnemonic, register, label, directive, symbol)
        if is_ident_start(b) {
            let start = i;
            i += 1;
            while i < close_quote && (is_ident_continue(source[i]) || source[i] == b'.') {
                i += 1;
            }
            // Symbolic label `foo:`
            if stmt_start && i < close_quote && source[i] == b':' {
                out.push(HighlightSpan::with_role(start, i, "function", Some("symbol")));
                out.push(HighlightSpan::plain(i, i + 1, "operator"));
                i += 1;
                stmt_start = true;
                in_branch_stmt = false;
                continue;
            }
            let word = std::str::from_utf8(&source[start..i]).unwrap_or("");
            let lower = word.to_ascii_lowercase();
            let (kind, role) = if stmt_start && is_asm_mnemonic(word) {
                if is_branch_mnemonic(&lower) {
                    in_branch_stmt = true;
                }
                ("keyword", None)
            } else if is_asm_register(word) {
                ("parameter", None)
            } else if is_intel_size_qualifier(&lower) {
                ("builtin-type", None)
            } else if is_keil_directive(&lower) {
                ("preproc", None)
            } else if is_asm_mnemonic(word) {
                if is_branch_mnemonic(&lower) {
                    in_branch_stmt = true;
                }
                ("keyword", None)
            } else if in_branch_stmt {
                ("function", Some("symbol"))
            } else if is_upper_const(word) {
                ("preproc", Some("symbol"))
            } else {
                ("variable", Some("symbol"))
            };
            out.push(HighlightSpan::with_role(start, i, kind, role));
            stmt_start = matches!(lower.as_str(), "lock" | "rep" | "repz" | "repnz");
            continue;
        }

        // Statement separator `;` resets statement state
        if b == b';' {
            out.push(HighlightSpan::plain(i, i + 1, "operator"));
            stmt_start = true;
            in_branch_stmt = false;
            i += 1;
            continue;
        }

        // Other ASCII punctuation/operators
        if matches!(
            b,
            b',' | b'[' | b']' | b'{' | b'}' | b'(' | b')' | b'!' | b'+' | b'-' | b'*' | b'/'
                | b'=' | b':' | b'#' | b'$' | b'&' | b'|' | b'^' | b'~' | b'<' | b'>'
        ) {
            out.push(HighlightSpan::plain(i, i + 1, "operator"));
            i += 1;
            continue;
        }

        // Advance safely over multi-byte UTF-8 if present
        let step = std::str::from_utf8(&source[i..close_quote])
            .ok()
            .and_then(|s| s.chars().next())
            .map_or(1, |c| c.len_utf8());
        i += step;
    }

    if close_quote < end_byte {
        out.push(HighlightSpan::plain(close_quote, end_byte, "string"));
    }
}

/// Highlight a bare-brace inline assembly body (Keil ARMCC v5 `__asm void fn(void) { ... }` or `__asm { ... }`).
pub(crate) fn emit_bare_asm_spans(
    source: &[u8],
    start_byte: usize,
    end_byte: usize,
    globals: &HashSet<&str>,
    params: &HashSet<&str>,
    out: &mut Vec<HighlightSpan>,
) {
    let mut i = start_byte;
    let mut stmt_start = true;
    let mut in_branch_stmt = false;

    while i < end_byte {
        let b = source[i];
        if b.is_ascii_whitespace() {
            if b == b'\n' || b == b'\r' {
                stmt_start = true;
                in_branch_stmt = false;
            }
            i += 1;
            continue;
        }

        if b == b'/' && i + 1 < end_byte && source[i + 1] == b'*' {
            let start = i;
            i += 2;
            while i + 1 < end_byte && !(source[i] == b'*' && source[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(end_byte);
            out.push(HighlightSpan::plain(start, i, "comment"));
            continue;
        }

        if (b == b'/' && i + 1 < end_byte && source[i + 1] == b'/') || b == b';' || b == b'@' {
            let start = i;
            while i < end_byte && source[i] != b'\n' {
                i += 1;
            }
            out.push(HighlightSpan::plain(start, i, "comment"));
            continue;
        }

        // Keil pipe-quoted symbol `|Image$$RW_IRAM1$$ZI$$Base|`
        if b == b'|' {
            let start = i;
            let mut j = i + 1;
            while j < end_byte && source[j] != b'|' && source[j] != b'\n' {
                j += 1;
            }
            if j < end_byte && source[j] == b'|' && j > start + 1 {
                i = j + 1;
                out.push(HighlightSpan::plain(
                    start,
                    i,
                    if stmt_start { "function" } else { "variable" },
                ));
                stmt_start = false;
                continue;
            }
        }

        // Keil `:DEF:` / `:SHL:` / `:LAND:` operators
        if b == b':' && i + 2 < end_byte && source[i + 1].is_ascii_alphabetic() {
            let start = i;
            let mut j = i + 1;
            while j < end_byte && source[j].is_ascii_alphabetic() {
                j += 1;
            }
            if j < end_byte && source[j] == b':' {
                i = j + 1;
                out.push(HighlightSpan::plain(start, i, "operator"));
                stmt_start = false;
                continue;
            }
        }

        // String literal inside bare asm (e.g. `DCB "ok", 0`)
        if b == b'"' || b == b'\'' {
            let start = i;
            let quote = b;
            i += 1;
            while i < end_byte && source[i] != b'\n' {
                if source[i] == b'\\' && i + 1 < end_byte {
                    i += 2;
                    continue;
                }
                if source[i] == quote {
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push(HighlightSpan::plain(start, i, "string"));
            stmt_start = false;
            continue;
        }

        let is_prefixed_num = matches!(b, b'#' | b'$' | b'=')
            && i + 1 < end_byte
            && (source[i + 1].is_ascii_digit()
                || (source[i + 1] == b'-'
                    && i + 2 < end_byte
                    && source[i + 2].is_ascii_digit()));
        if b.is_ascii_digit() || is_prefixed_num {
            let start = i;
            if matches!(b, b'#' | b'$' | b'=') {
                i += 1;
                if i < end_byte && source[i] == b'-' {
                    i += 1;
                }
            }
            while i < end_byte && (source[i].is_ascii_alphanumeric() || source[i] == b'_') {
                i += 1;
            }
            if stmt_start && b.is_ascii_digit() && i < end_byte && source[i] == b':' {
                i += 1;
                out.push(HighlightSpan::plain(start, i, "function"));
                stmt_start = true;
                in_branch_stmt = false;
                continue;
            }
            let tok = std::str::from_utf8(&source[start..i]).unwrap_or("");
            let is_local_ref = in_branch_stmt
                && b.is_ascii_digit()
                && tok.len() >= 2
                && matches!(tok.as_bytes()[tok.len() - 1], b'b' | b'f' | b'B' | b'F')
                && tok[..tok.len() - 1].bytes().all(|d| d.is_ascii_digit());
            out.push(HighlightSpan::with_role(
                start,
                i,
                if is_local_ref { "function" } else { "number" },
                if is_local_ref { None } else { Some("number") },
            ));
            stmt_start = false;
            continue;
        }

        if is_ident_start(b) {
            let start = i;
            i += 1;
            while i < end_byte && (is_ident_continue(source[i]) || source[i] == b'.') {
                i += 1;
            }
            if stmt_start && i < end_byte && source[i] == b':' {
                out.push(HighlightSpan::with_role(start, i, "function", Some("symbol")));
                out.push(HighlightSpan::plain(i, i + 1, "operator"));
                i += 1;
                stmt_start = true;
                in_branch_stmt = false;
                continue;
            }
            let word = std::str::from_utf8(&source[start..i]).unwrap_or("");
            let lower = word.to_ascii_lowercase();
            let (kind, role) = if stmt_start && is_asm_mnemonic(word) {
                if is_branch_mnemonic(&lower) {
                    in_branch_stmt = true;
                }
                ("keyword", None)
            } else if is_asm_register(word) {
                ("parameter", None)
            } else if is_intel_size_qualifier(&lower) {
                ("builtin-type", None)
            } else if is_keil_directive(&lower) {
                ("preproc", None)
            } else if is_asm_mnemonic(word) {
                if is_branch_mnemonic(&lower) {
                    in_branch_stmt = true;
                }
                ("keyword", None)
            } else if in_branch_stmt {
                ("function", Some("symbol"))
            } else if is_upper_const(word) {
                ("preproc", Some("symbol"))
            } else if params.contains(word) {
                ("parameter", Some("symbol"))
            } else if globals.contains(word) {
                ("global", Some("symbol"))
            } else {
                ("variable", Some("symbol"))
            };
            out.push(HighlightSpan::with_role(start, i, kind, role));
            stmt_start = matches!(lower.as_str(), "lock" | "rep" | "repz" | "repnz");
            continue;
        }

        if matches!(
            b,
            b',' | b'[' | b']' | b'{' | b'}' | b'(' | b')' | b'!' | b'+' | b'-' | b'*' | b'/'
                | b'=' | b':' | b'#' | b'$' | b'&' | b'|' | b'^' | b'~' | b'<' | b'>'
        ) {
            out.push(HighlightSpan::plain(i, i + 1, "operator"));
            i += 1;
            continue;
        }

        let step = std::str::from_utf8(&source[i..end_byte])
            .ok()
            .and_then(|s| s.chars().next())
            .map_or(1, |c| c.len_utf8());
        i += step;
    }
}

/// Skip whitespace & comments starting at `pos`, returning next code byte offset.
fn skip_ws_and_comments(bytes: &[u8], mut pos: usize) -> usize {
    while pos < bytes.len() {
        if bytes[pos].is_ascii_whitespace() {
            pos += 1;
        } else if pos + 1 < bytes.len() && bytes[pos] == b'/' && bytes[pos + 1] == b'/' {
            pos += 2;
            while pos < bytes.len() && bytes[pos] != b'\n' {
                pos += 1;
            }
        } else if pos + 1 < bytes.len() && bytes[pos] == b'/' && bytes[pos + 1] == b'*' {
            pos += 2;
            while pos + 1 < bytes.len() && !(bytes[pos] == b'*' && bytes[pos + 1] == b'/') {
                pos += 1;
            }
            pos = (pos + 2).min(bytes.len());
        } else {
            break;
        }
    }
    pos
}

/// Find matching closing brace `}` for `{` at `open_brace`, skipping C comments & string literals.
fn find_matching_brace(bytes: &[u8], open_brace: usize) -> Option<usize> {
    if bytes.get(open_brace) != Some(&b'{') {
        return None;
    }
    let mut depth = 1i32;
    let mut i = open_brace + 1;
    let mut in_block_comment = false;
    let mut in_line_comment = false;
    let mut in_str: Option<u8> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if in_line_comment {
            if b == b'\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if let Some(q) = in_str {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q || b == b'\n' {
                in_str = None;
            }
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            in_block_comment = true;
            i += 2;
            continue;
        }
        // In Keil bare ASM, `;` comments out to end of line
        if b == b';' {
            in_line_comment = true;
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            in_str = Some(b);
            i += 1;
            continue;
        }
        if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// Pre-scan C/C++ source for:
/// 1. Bare-brace inline assembly blocks:
///    - Keil ARMCC v5 `__asm void PendSV_Handler(void) { ... }`
///    - Keil / MSVC `__asm { ... }` / `asm { ... }` / `__ASM { ... }`
/// 2. Parenthesized inline-asm template string ranges (for CMSIS `__ASM volatile("...")`, IAR `asm("...")`,
///    and any GCC inline asm whose parent became an `ERROR` node).
pub(crate) fn scan_c_inline_asm_regions(
    code: &str,
) -> (Vec<BareAsmBlock>, Vec<(usize, usize)>) {
    let mut bare_blocks = Vec::new();
    let mut template_strings = Vec::new();

    if !code.contains("asm") && !code.contains("ASM") {
        return (bare_blocks, template_strings);
    }

    let bytes = code.as_bytes();
    let mut i = 0usize;
    let mut line_start = true;
    let mut on_preproc_line = false;

    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\n' {
            line_start = true;
            on_preproc_line = false;
            i += 1;
            continue;
        }
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        if b == b'"' || b == b'\'' {
            let q = b;
            i += 1;
            while i < bytes.len() && bytes[i] != b'\n' {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            line_start = false;
            continue;
        }
        if line_start && b == b'#' {
            on_preproc_line = true;
            line_start = false;
            i += 1;
            continue;
        }
        line_start = false;

        if is_ident_start(b) {
            let start = i;
            i += 1;
            while i < bytes.len() && is_ident_continue(bytes[i]) {
                i += 1;
            }
            if on_preproc_line {
                continue;
            }
            let word = &code[start..i];
            if !matches!(word, "asm" | "__asm" | "__asm__" | "__ASM" | "__ASM__") {
                continue;
            }

            let mut p = skip_ws_and_comments(bytes, i);
            // Consume optional qualifiers (`volatile`, `__volatile__`, `__volatile`, `inline`, `goto`)
            let mut saw_qualifier = false;
            loop {
                if p < bytes.len() && is_ident_start(bytes[p]) {
                    let qs = p;
                    let mut qe = p + 1;
                    while qe < bytes.len() && is_ident_continue(bytes[qe]) {
                        qe += 1;
                    }
                    let qw = &code[qs..qe];
                    if matches!(qw, "volatile" | "__volatile__" | "__volatile" | "inline" | "goto") {
                        saw_qualifier = true;
                        p = skip_ws_and_comments(bytes, qe);
                        continue;
                    }
                }
                break;
            }

            if p >= bytes.len() {
                continue;
            }

            // Case 1: Parenthesized GCC / CMSIS / IAR inline asm: `asm [volatile] ("..." ...)`
            if bytes[p] == b'(' {
                let mut q = skip_ws_and_comments(bytes, p + 1);
                // Collect one or more adjacent string literals before `:` or `)`
                while q < bytes.len() && bytes[q] == b'"' {
                    let s_start = q;
                    q += 1;
                    while q < bytes.len() {
                        if bytes[q] == b'\\' && q + 1 < bytes.len() {
                            q += 2;
                            continue;
                        }
                        if bytes[q] == b'"' {
                            q += 1;
                            break;
                        }
                        q += 1;
                    }
                    template_strings.push((s_start, q));
                    q = skip_ws_and_comments(bytes, q);
                }
                continue;
            }

            // Case 2: Direct bare-brace block: `__asm { ... }` / `asm { ... }`
            if bytes[p] == b'{' {
                if let Some(close) = find_matching_brace(bytes, p) {
                    bare_blocks.push(BareAsmBlock {
                        body_open_brace: p,
                        body_close_brace: close,
                    });
                    i = close + 1;
                    continue;
                }
            }

            // Case 3: Keil ARMCC v5 `__asm` function: `__asm void PendSV_Handler(void) { ... }`
            if !saw_qualifier && matches!(word, "__asm" | "__ASM") {
                // Scan forward up to `{` (must pass through `(...)` and must NOT hit `;`)
                let mut scan = p;
                let mut saw_lparen = false;
                let mut paren_depth = 0i32;
                let mut found_open_brace = None;
                let limit = (p + 320).min(bytes.len());
                while scan < limit {
                    let ch = bytes[scan];
                    if ch == b';' && paren_depth == 0 {
                        break;
                    }
                    if ch == b'(' {
                        saw_lparen = true;
                        paren_depth += 1;
                    } else if ch == b')' {
                        paren_depth -= 1;
                    } else if ch == b'{' && saw_lparen && paren_depth == 0 {
                        found_open_brace = Some(scan);
                        break;
                    }
                    scan += 1;
                }
                if let Some(open_brace) = found_open_brace {
                    if let Some(close_brace) = find_matching_brace(bytes, open_brace) {
                        bare_blocks.push(BareAsmBlock {
                            body_open_brace: open_brace,
                            body_close_brace: close_brace,
                        });
                        i = close_brace + 1;
                        continue;
                    }
                }
            }
            continue;
        }

        i += 1;
    }

    bare_blocks.sort_unstable_by_key(|b| (b.body_open_brace, b.body_close_brace));
    template_strings.sort_unstable();
    template_strings.dedup();
    (bare_blocks, template_strings)
}

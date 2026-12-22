#!/usr/bin/env python3
"""Unlock hidden `gemini-3.8-flash-tiered` (MODEL_PLACEHOLDER_M322) in `agy` CLI
and expose it in both the main model picker and Orchestrator (planner/executor).

Verified targets: macOS arm64 `agy` 1.5.20 and 1.5.32 (Go Mach-O binary).

What it patches (dynamically resolved via Go pclntab & Mach-O headers):
  1. `codeassistclient.(*CodeAssistClient).fetchAvailableModels` return path:
     Pure leaf ARM64 code cave (in `__TEXT` trailing zero padding, zero runtime
     calls, zero stack frame, 100% GC-safe & idempotent) appends
     `"gemini-3.8-flash-tiered"` to `resp.AgentModelSorts[0].Groups[0].ModelIds`
     when `len < cap`.
  2. `codeassistclient.modelDetailsToClientModelConfig`:
     Pure leaf ARM64 hook sets `details.DisplayName = "Gemini 3.8 Flash"` when
     `modelId` is `"gemini-3.8-flash-tiered"` and `DisplayName` is empty, so
     both `ClientModelConfig.Label` and `ClientModelSort.ModelLabels` populate.
  3. `store.parseOrchestratorRoles` (before `encoding/json.Unmarshal`):
     Pure leaf ARM64 hook compacts whitespace in the freshly allocated JSON
     `[]byte` buffer and inserts `,"gemini-3.8-flash-tiered"` before each
     closing `"]`, so both Planner and Executor accept `Gemini 3.8 Flash` even
     when `orchestrator-model-roles` is fetched from the remote server/daemon.
  4. Embedded `"orchestrator-model-roles"` Mendel JSON:
     In-place same-length rewrite appending `"gemini-3.8-flash-tiered"` to both
     `orchestrators` and `executors` (fallback when offline).

Usage:
    agy-flash-patch.py --binary ~/.local/bin/agy --locate
    agy-flash-patch.py --binary ~/.local/bin/agy --in-place
    agy-flash-patch.py --binary ~/.local/bin/agy --restore
"""

import argparse
from collections.abc import Callable
from dataclasses import dataclass
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile

PCLNTAB_MAGIC = 0xFFFFFFF1
MODEL_ID = b"gemini-3.8-flash-tiered"
INSERT_ENTRY = b',"' + MODEL_ID + b'"'  # 26 bytes: ,"gemini-3.8-flash-tiered"
DISPLAY_NAME = b"Gemini 3.8 Flash"
CAVE_MAGIC = b"AGY_FLASH_M322_V2\x00"

SYM_FETCH = "codeassistclient.(*CodeAssistClient).fetchAvailableModels"
SYM_FETCH_ENTRY = "codeassistclient.(*CodeAssistClient).fetchAvailableModelsEntry"
SYM_TO_CONFIG = "codeassistclient.modelDetailsToClientModelConfig"
SYM_ORCH_ROLES = "store.parseOrchestratorRoles"

VENEER_SIZE = 12
VENEER_REG = 16
ARM64_PAGESIZE = 16384
CODESIGN_BIN = "/usr/bin/codesign"


class PatchError(Exception):
    pass


@dataclass(frozen=True)
class MachoInfo:
    text_seg_vmaddr: int
    text_seg_fileoff: int
    text_seg_end: int
    text_vmaddr: int
    text_fileoff: int
    text_gaps: tuple[tuple[int, int], ...]


@dataclass(frozen=True)
class HookPlan:
    name: str
    site_off: int
    site_va: int
    target_va: int
    already: bool
    mode: str
    bl_word: int
    tramp_off: int | None
    tramp_va: int | None
    veneer_bytes: bytes | None


@dataclass(frozen=True)
class PatchResult:
    buf: bytes
    unchanged: bool
    patched: bool
    is_fresh: bool
    cave_off: int
    cave_va: int
    cave_size: int
    cave_exists: bool
    hooks: tuple[HookPlan, ...]
    roles_off: int
    roles_len: int
    roles_changed: bool

    def to_summary(self, bin_path: str, raw_len: int, raw_sha: str) -> dict[str, object]:
        return {
            "binary": bin_path,
            "size": raw_len,
            "sha256": raw_sha,
            "patched": self.patched,
            "cave": {
                "fileoff": self.cave_off,
                "va": self.cave_va,
                "size": self.cave_size,
                "exists": self.cave_exists,
            },
            "hooks": [
                {
                    "name": h.name,
                    "fileoff": h.site_off,
                    "va": h.site_va,
                    "targetVa": h.target_va,
                    "mode": h.mode,
                    "trampFileoff": h.tramp_off,
                    "trampVa": h.tramp_va,
                    "patched": h.already,
                }
                for h in self.hooks
            ],
            "orchestratorRoles": {
                "fileoff": self.roles_off,
                "len": self.roles_len,
                "willChange": self.roles_changed,
            },
        }


def _emit(line: str, *, stderr: bool = False) -> None:
    out = sys.stderr if stderr else sys.stdout
    _ = out.write(f"{line}\n")


def _u32(data: bytes | bytearray, off: int) -> int:
    return int(struct.unpack_from("<I", data, off)[0])


def _u64(data: bytes | bytearray, off: int) -> int:
    return int(struct.unpack_from("<Q", data, off)[0])


# ---------------------------------------------------------------------------
# Mach-O & Go pclntab parsing
# ---------------------------------------------------------------------------

def _parse_text_segment(
    data: bytes,
    off: int,
) -> tuple[int, int, int, int, int, list[tuple[int, int]]]:
    seg_vmaddr = _u64(data, off + 24)
    seg_fileoff = _u64(data, off + 40)
    text_seg_end = seg_fileoff + _u64(data, off + 48)
    nsects = _u32(data, off + 64)
    sect = off + 72
    text_vmaddr = text_fileoff = -1
    sects: list[tuple[int, int]] = []
    for _ in range(nsects):
        sname = data[sect:sect + 16].rstrip(b"\0")
        s_addr = _u64(data, sect + 32)
        s_size = _u64(data, sect + 40)
        s_off = _u32(data, sect + 48)
        sects.append((s_off, s_off + s_size))
        if sname == b"__text":
            text_vmaddr, text_fileoff = s_addr, s_off
        sect += 80
    if text_vmaddr < 0:
        raise PatchError("Mach-O __TEXT/__text not found")
    return seg_vmaddr, seg_fileoff, text_seg_end, text_vmaddr, text_fileoff, sects


def _compute_text_gaps(
    sects: list[tuple[int, int]],
    min_gap_start: int,
    text_seg_end: int,
) -> tuple[tuple[int, int], ...]:
    gaps: list[tuple[int, int]] = []
    cursor = min_gap_start
    for s_off, s_end in sorted(sects):
        if s_off > cursor:
            gaps.append((cursor, s_off))
        if s_end > cursor:
            cursor = s_end
    if text_seg_end > cursor:
        gaps.append((cursor, text_seg_end))
    return tuple(gaps)


def parse_macho_arm64(data: bytes) -> MachoInfo:
    if len(data) < 32 or data[:4] != b"\xcf\xfa\xed\xfe":
        raise PatchError("Only 64-bit little-endian Mach-O is supported")
    cputype = _u32(data, 4)
    if cputype != 0x0100000C:
        raise PatchError(f"Only arm64 Mach-O is supported (got cputype {cputype:#x})")
    ncmds = _u32(data, 16)
    hdr_end = 32 + _u32(data, 20)
    off = 32
    text_parsed: tuple[int, int, int, int, int, list[tuple[int, int]]] | None = None
    has_code_signature = False

    for _ in range(ncmds):
        if off + 8 > len(data):
            raise PatchError("Truncated Mach-O load commands")
        cmd, size = _u32(data, off), _u32(data, off + 4)
        if size < 8 or off + size > len(data):
            raise PatchError(f"Invalid Mach-O load command size {size} at 0x{off:x}")
        if cmd == 0x1D:
            has_code_signature = True
        elif cmd == 0x19 and data[off + 8:off + 24].rstrip(b"\0") == b"__TEXT":
            text_parsed = _parse_text_segment(data, off)
        off += size

    if text_parsed is None:
        raise PatchError("Mach-O __TEXT/__text not found")

    seg_vmaddr, seg_fileoff, text_seg_end, text_vmaddr, text_fileoff, sects = text_parsed
    # 若尚无 LC_CODE_SIGNATURE，在 load commands 后预留 16B，防止 codesign 追加命令覆盖跳板
    min_gap_start = max(seg_fileoff, hdr_end + (0 if has_code_signature else 16))
    return MachoInfo(
        text_seg_vmaddr=seg_vmaddr,
        text_seg_fileoff=seg_fileoff,
        text_seg_end=text_seg_end,
        text_vmaddr=text_vmaddr,
        text_fileoff=text_fileoff,
        text_gaps=_compute_text_gaps(sects, min_gap_start, text_seg_end),
    )


def fileoff_to_va(macho: MachoInfo, fileoff: int) -> int:
    return macho.text_seg_vmaddr + (fileoff - macho.text_seg_fileoff)


def va_to_fileoff(macho: MachoInfo, va: int) -> int | None:
    off = va - macho.text_seg_vmaddr + macho.text_seg_fileoff
    if macho.text_seg_fileoff <= off < macho.text_seg_end:
        return off
    return None


def find_pclntab(data: bytes) -> tuple[int, int]:
    magic = struct.pack("<I", PCLNTAB_MAGIC)
    pos = 0
    while True:
        i = data.find(magic + b"\x00\x00", pos)
        if i < 0:
            raise PatchError("Go pclntab not found")
        pos = i + 1
        if data[i + 6] != 4 or data[i + 7] != 8:
            continue
        nfunc = _u64(data, i + 8)
        if not 1000 < nfunc < 5_000_000:
            continue
        fn_off = _u64(data, i + 32)
        head = data[i + fn_off:i + fn_off + 16]
        if head and all(0x20 <= c < 0x7F for c in head):
            return i, nfunc


def locate_symbols(data: bytes, targets: list[str]) -> dict[str, tuple[int, int, str]]:
    base, nfunc = find_pclntab(data)
    fnstart = base + _u64(data, base + 32)
    pcln = base + _u64(data, base + 64)
    found: dict[str, tuple[int, int, str]] = {}
    for i in range(nfunc):
        entryoff = _u32(data, pcln + i * 8)
        funcoff = _u32(data, pcln + i * 8 + 4)
        next_entryoff = _u32(data, pcln + (i + 1) * 8)
        nameoff = int(struct.unpack_from("<i", data, pcln + funcoff + 4)[0])
        s = fnstart + nameoff
        e = data.find(b"\0", s)
        if e < 0:
            continue
        name = data[s:e].decode("utf-8", "replace")
        for t in targets:
            if name == t or name.endswith("/" + t):
                found[t] = (entryoff, next_entryoff - entryoff, name)
        if len(found) == len(targets):
            break
    missing = [t for t in targets if t not in found]
    if missing:
        raise PatchError(f"Missing Go symbols in binary: {missing}")
    return found


def find_text_cave(data: bytes, macho: MachoInfo, needed_bytes: int) -> tuple[int, bool]:
    # 优先查找已存在的 cave 标记（尾部间隙优先，其次段内其他间隙）
    ordered_gaps = list(reversed(macho.text_gaps))
    for gap_start, gap_end in ordered_gaps:
        for marker in (CAVE_MAGIC, b"AGY_FLASH_M322_V1\x00"):
            existing = data.find(marker, gap_start, gap_end)
            if existing >= 0 and existing + needed_bytes <= gap_end:
                return existing, True

    # 未找到既有 cave 时，在 __TEXT 零填充间隙中分配对齐空间
    for align in (0x40, 0x10, 0x4):
        mask = align - 1
        for gap_start, gap_end in ordered_gaps:
            cave = (gap_start + mask) & ~mask
            if cave + needed_bytes > gap_end:
                continue
            if not any(data[cave:cave + needed_bytes]):
                return cave, False

    raise PatchError(f"Not enough zero-padding space ({needed_bytes}B) in __TEXT segment")


# ---------------------------------------------------------------------------
# Minimal ARM64 instruction encoders & veneer helpers
# ---------------------------------------------------------------------------

def in_b_range(from_va: int, to_va: int) -> bool:
    delta = to_va - from_va
    return delta % 4 == 0 and -(1 << 27) <= delta < (1 << 27)


def enc_b(from_va: int, to_va: int, link: bool = False) -> int:
    delta = to_va - from_va
    if not in_b_range(from_va, to_va):
        raise PatchError(f"ARM64 branch out of range: 0x{from_va:x} -> 0x{to_va:x} (delta={delta:#x})")
    imm26 = (delta >> 2) & 0x3FFFFFF
    return (0x94000000 if link else 0x14000000) | imm26


def decode_bl_target(site_va: int, word: int) -> int | None:
    if (word & 0xFC000000) != 0x94000000:
        return None
    imm26 = word & 0x3FFFFFF
    if imm26 & (1 << 25):
        imm26 -= 1 << 26
    return site_va + (imm26 << 2)


def enc_adrp(from_va: int, to_va: int, rd: int) -> int:
    page_delta = ((to_va & ~0xFFF) - (from_va & ~0xFFF)) >> 12
    if not (-(1 << 20) <= page_delta < (1 << 20)):
        raise PatchError(f"ARM64 adrp out of range: 0x{from_va:x} -> 0x{to_va:x}")
    immlo = page_delta & 0x3
    immhi = (page_delta >> 2) & 0x7FFFF
    return 0x90000000 | (immlo << 29) | (immhi << 5) | (rd & 0x1F)


def enc_br(rn: int) -> int:
    return 0xD61F0000 | ((rn & 0x1F) << 5)


def encode_veneer(tramp_va: int, target_va: int, reg: int = VENEER_REG) -> bytes:
    """12 字节 ARM64 远跳跳板: ADRP X16 + ADD X16 + BR X16（±4GB 覆盖，保留 X30 返回地址）."""
    return struct.pack(
        "<III",
        enc_adrp(tramp_va, target_va, reg),
        enc_add_imm(reg, reg, target_va & 0xFFF),
        enc_br(reg),
    )


def decode_veneer_target(data: bytes, tramp_off: int, tramp_va: int, reg: int = VENEER_REG) -> int | None:
    if tramp_off < 0 or tramp_off + VENEER_SIZE > len(data):
        return None
    w0 = _u32(data, tramp_off)
    w1 = _u32(data, tramp_off + 4)
    w2 = _u32(data, tramp_off + 8)
    if (w0 & 0x9F00001F) != (0x90000000 | (reg & 0x1F)):
        return None
    if (w1 & 0xFFC003FF) != (0x91000000 | ((reg & 0x1F) << 5) | (reg & 0x1F)):
        return None
    if w2 != enc_br(reg):
        return None
    immlo = (w0 >> 29) & 0x3
    immhi = (w0 >> 5) & 0x7FFFF
    imm_pages = (immhi << 2) | immlo
    if imm_pages & (1 << 20):
        imm_pages -= 1 << 21
    page_va = (tramp_va & ~0xFFF) + (imm_pages << 12)
    page_off = (w1 >> 10) & 0xFFF
    return page_va + page_off


def enc_b_cond(from_va: int, to_va: int, cond: int) -> int:
    delta = to_va - from_va
    if delta % 4 != 0 or not (-(1 << 20) <= delta < (1 << 20)):
        raise PatchError("ARM64 b.cond out of range")
    imm19 = (delta >> 2) & 0x7FFFF
    return 0x54000000 | (imm19 << 5) | (cond & 0xF)


def enc_cbz(from_va: int, to_va: int, rt: int, nz: bool = False) -> int:
    delta = to_va - from_va
    if delta % 4 != 0 or not (-(1 << 20) <= delta < (1 << 20)):
        raise PatchError("ARM64 cbz/cbnz out of range")
    imm19 = (delta >> 2) & 0x7FFFF
    return (0xB5000000 if nz else 0xB4000000) | (imm19 << 5) | (rt & 0x1F)


def enc_adr(from_va: int, to_va: int, rd: int) -> int:
    delta = to_va - from_va
    if not (-(1 << 20) <= delta < (1 << 20)):
        raise PatchError("ARM64 adr out of range")
    immlo = delta & 0x3
    immhi = (delta >> 2) & 0x7FFFF
    return 0x10000000 | (immlo << 29) | (immhi << 5) | (rd & 0x1F)


def enc_ldp(rt1: int, rt2: int, rn: int, off: int) -> int:
    if off % 8 != 0 or not (-512 <= off <= 504):
        raise PatchError(f"ARM64 ldp offset out of range: {off}")
    imm7 = (off // 8) & 0x7F
    return 0xA9400000 | (imm7 << 15) | ((rt2 & 0x1F) << 10) | ((rn & 0x1F) << 5) | (rt1 & 0x1F)


def enc_stp(rt1: int, rt2: int, rn: int, off: int) -> int:
    if off % 8 != 0 or not (-512 <= off <= 504):
        raise PatchError(f"ARM64 stp offset out of range: {off}")
    imm7 = (off // 8) & 0x7F
    return 0xA9000000 | (imm7 << 15) | ((rt2 & 0x1F) << 10) | ((rn & 0x1F) << 5) | (rt1 & 0x1F)


def enc_ldr_uoff(rt: int, rn: int, off: int) -> int:
    if off % 8 != 0 or not (0 <= off <= 32760):
        raise PatchError(f"ARM64 ldr offset out of range: {off}")
    imm12 = (off // 8) & 0xFFF
    return 0xF9400000 | (imm12 << 10) | ((rn & 0x1F) << 5) | (rt & 0x1F)


def enc_str_uoff(rt: int, rn: int, off: int) -> int:
    if off % 8 != 0 or not (0 <= off <= 32760):
        raise PatchError(f"ARM64 str offset out of range: {off}")
    imm12 = (off // 8) & 0xFFF
    return 0xF9000000 | (imm12 << 10) | ((rn & 0x1F) << 5) | (rt & 0x1F)


def enc_ldrb_reg(rt: int, rn: int, rm: int) -> int:
    # ldrb wt, [xn, xm]
    return 0x38606800 | ((rm & 0x1F) << 16) | ((rn & 0x1F) << 5) | (rt & 0x1F)


def enc_strb_reg(rt: int, rn: int, rm: int) -> int:
    # strb wt, [xn, xm]
    return 0x38206800 | ((rm & 0x1F) << 16) | ((rn & 0x1F) << 5) | (rt & 0x1F)


def enc_ldr_reg(rt: int, rn: int, rm: int) -> int:
    # ldr xt, [xn, xm]
    return 0xF8606800 | ((rm & 0x1F) << 16) | ((rn & 0x1F) << 5) | (rt & 0x1F)


def enc_movz(rd: int, imm16: int) -> int:
    return 0xD2800000 | ((imm16 & 0xFFFF) << 5) | (rd & 0x1F)


def enc_mov_reg(rd: int, rm: int) -> int:
    return 0xAA0003E0 | ((rm & 0x1F) << 16) | (rd & 0x1F)


def enc_eor_imm1(rd: int, rn: int) -> int:
    # eor xd, xn, #1  (N=1, immr=0, imms=0)
    return 0xD2400000 | ((rn & 0x1F) << 5) | (rd & 0x1F)


def enc_cmp_reg(rn: int, rm: int) -> int:
    return 0xEB00001F | ((rm & 0x1F) << 16) | ((rn & 0x1F) << 5)


def enc_cmp_imm(rn: int, imm12: int) -> int:
    return 0xF100001F | ((imm12 & 0xFFF) << 10) | ((rn & 0x1F) << 5)


def enc_add_imm(rd: int, rn: int, imm12: int) -> int:
    return 0x91000000 | ((imm12 & 0xFFF) << 10) | ((rn & 0x1F) << 5) | (rd & 0x1F)


def enc_sub_imm(rd: int, rn: int, imm12: int) -> int:
    return 0xD1000000 | ((imm12 & 0xFFF) << 10) | ((rn & 0x1F) << 5) | (rd & 0x1F)


def enc_add_reg(rd: int, rn: int, rm: int) -> int:
    return 0x8B000000 | ((rm & 0x1F) << 16) | ((rn & 0x1F) << 5) | (rd & 0x1F)


def enc_add_lsl(rd: int, rn: int, rm: int, shift: int) -> int:
    return 0x8B000000 | ((rm & 0x1F) << 16) | ((shift & 0x3F) << 10) | ((rn & 0x1F) << 5) | (rd & 0x1F)


ENC_MOV_X1_XZR = 0xAA1F03E1
ENC_ORR_X6_XZR_1 = 0xB24003E6
ENC_RET = 0xD65F03C0

COND_EQ = 0x0
COND_NE = 0x1
COND_GE = 0xA
COND_LT = 0xB
COND_GT = 0xC
COND_LE = 0xD


class Arm64Asm:
    def __init__(self, base_va: int):
        self.base_va = base_va
        self.insns: list[int] = []
        self.labels: dict[str, int] = {}
        self.fixups: list[tuple[int, int, Callable[[int, dict[str, int]], int]]] = []

    def pc(self) -> int:
        return self.base_va + len(self.insns) * 4

    def label(self, name: str):
        self.labels[name] = self.pc()

    def emit(self, word: int):
        self.insns.append(word)

    def defer(self, fn: Callable[[int, dict[str, int]], int]):
        idx = len(self.insns)
        self.insns.append(0)
        self.fixups.append((idx, self.base_va + idx * 4, fn))

    def finish(self) -> list[int]:
        for idx, va, fn in self.fixups:
            self.insns[idx] = fn(va, self.labels)
        return self.insns


def build_cave_blob(cave_va: int, fetch_variant: str = "legacy"):
    """Assemble static strings + three pure-leaf ARM64 hooks at `cave_va`.

    `fetch_variant` selects the return-site shape of fetchAvailableModels:
      - "legacy": site is `mov x1, xzr; mov x2, xzr; ldr x29, [sp], #0x10; ret`
      - "ldr_sp60": site is `ldp x1, x2, [sp,#0x50]; ldr x0, [sp,#0x60];
        ldur x29, [sp,#-8]; ldr x30, [sp], #0xa0; ret` (agy >= 1.5.28).
        The displaced load is emitted as the cave prelude, and x1/x2 (error
        return) are left untouched.
      - "entry_store:<off>": site is `str x0, [sp, #<off>]` in
        `fetchAvailableModelsEntry` after `fetchServedModels` returns a
        response in x0 (agy >= 1.5.32). The displaced store is emitted at
        the cave tail before RET, preserving x0 and all error returns.

    Layout:
      +0x00: CAVE_MAGIC
      +0x20: "gemini-3.8-flash-tiered\0"
      +0x40: "Gemini 3.8 Flash\0"
      +0x60: ',"gemini-3.8-flash-tiered"\0' (26 bytes)
      +0x80: hook_fetch
      +0x..: hook_display_name
      +0x..: hook_orchestrator_json
    """
    entry_store_off: int | None = None
    if fetch_variant.startswith("entry_store:"):
        entry_store_off = int(fetch_variant.split(":", 1)[1], 0)
        if entry_store_off % 8 != 0 or not (0 <= entry_store_off <= 32760):
            raise PatchError(f"Invalid entry_store stack offset: {entry_store_off:#x}")

    header = bytearray(0x80)
    header[0x00:0x00 + len(CAVE_MAGIC)] = CAVE_MAGIC
    header[0x20:0x20 + len(MODEL_ID)] = MODEL_ID
    header[0x40:0x40 + len(DISPLAY_NAME)] = DISPLAY_NAME
    header[0x60:0x60 + len(INSERT_ENTRY)] = INSERT_ENTRY

    str_model_va = cave_va + 0x20
    str_disp_va = cave_va + 0x40
    str_insert_va = cave_va + 0x60

    # --- Routine 1: hook_fetch (append gemini-3.8-flash-tiered to ModelIds) ---
    hook_fetch_va = cave_va + 0x80
    a1 = Arm64Asm(hook_fetch_va)
    if fetch_variant == "ldr_sp60":
        a1.emit(enc_ldr_uoff(0, 31, 0x60))                       # displaced: ldr x0, [sp, #0x60]
    a1.defer(lambda va, lb: enc_cbz(va, lb["done"], 0))
    a1.emit(enc_ldp(5, 6, 0, 0x20))                              # AgentModelSorts ptr, len
    a1.defer(lambda va, lb: enc_cbz(va, lb["done"], 5))
    a1.defer(lambda va, lb: enc_cbz(va, lb["done"], 6))
    a1.emit(enc_ldr_uoff(5, 5, 0))                               # sort0
    a1.defer(lambda va, lb: enc_cbz(va, lb["done"], 5))
    a1.emit(enc_ldp(6, 7, 5, 0x18))                              # sort0.Groups ptr, len
    a1.defer(lambda va, lb: enc_cbz(va, lb["done"], 6))
    a1.defer(lambda va, lb: enc_cbz(va, lb["done"], 7))
    a1.emit(enc_ldr_uoff(5, 6, 0))                               # group0
    a1.defer(lambda va, lb: enc_cbz(va, lb["done"], 5))
    a1.emit(enc_ldp(6, 7, 5, 0x18))                              # ModelIds ptr, len
    a1.emit(enc_ldr_uoff(8, 5, 0x28))                            # ModelIds cap
    a1.defer(lambda va, lb: enc_cbz(va, lb["done"], 6))
    a1.emit(enc_cmp_reg(7, 8))
    a1.defer(lambda va, lb: enc_b_cond(va, lb["done"], COND_GE))
    a1.emit(enc_adr(a1.pc(), str_model_va, 9))
    a1.emit(enc_ldr_uoff(10, 9, 0))                              # *(u64*)"gemini-3"
    a1.emit(enc_movz(11, 0))

    a1.label("loop")
    a1.emit(enc_cmp_reg(11, 7))
    a1.defer(lambda va, lb: enc_b_cond(va, lb["append"], COND_GE))
    a1.emit(enc_add_lsl(12, 6, 11, 4))
    a1.emit(enc_ldp(13, 14, 12, 0))
    a1.emit(enc_cmp_imm(14, len(MODEL_ID)))
    a1.defer(lambda va, lb: enc_b_cond(va, lb["next"], COND_NE))
    a1.defer(lambda va, lb: enc_cbz(va, lb["next"], 13))
    a1.emit(enc_ldr_uoff(15, 13, 0))
    a1.emit(enc_cmp_reg(15, 10))
    a1.defer(lambda va, lb: enc_b_cond(va, lb["done"], COND_EQ))

    a1.label("next")
    a1.emit(enc_add_imm(11, 11, 1))
    a1.defer(lambda va, lb: enc_b(va, lb["loop"]))

    a1.label("append")
    a1.emit(enc_add_lsl(12, 6, 7, 4))
    a1.emit(enc_movz(13, len(MODEL_ID)))
    a1.emit(enc_stp(9, 13, 12, 0))
    a1.emit(enc_add_imm(7, 7, 1))
    a1.emit(enc_str_uoff(7, 5, 0x20))

    a1.label("done")
    if fetch_variant == "legacy":
        a1.emit(ENC_MOV_X1_XZR)
    elif entry_store_off is not None:
        a1.emit(enc_str_uoff(0, 31, entry_store_off))              # displaced: str x0, [sp, #off]
    a1.emit(ENC_RET)
    insns1 = a1.finish()

    # --- Routine 2: hook_display_name (set DisplayName = "Gemini 3.8 Flash") ---
    hook_disp_va = hook_fetch_va + len(insns1) * 4
    a2 = Arm64Asm(hook_disp_va)
    a2.emit(enc_ldp(3, 4, 2, 0x8))
    a2.defer(lambda va, lb: enc_cbz(va, lb["ret"], 4, nz=True))
    a2.emit(enc_cmp_imm(1, len(MODEL_ID)))
    a2.defer(lambda va, lb: enc_b_cond(va, lb["ret"], COND_NE))
    a2.defer(lambda va, lb: enc_cbz(va, lb["ret"], 0))
    a2.emit(enc_adr(a2.pc(), str_model_va, 5))
    a2.emit(enc_ldr_uoff(6, 5, 0))
    a2.emit(enc_ldr_uoff(7, 0, 0))
    a2.emit(enc_cmp_reg(7, 6))
    a2.defer(lambda va, lb: enc_b_cond(va, lb["ret"], COND_NE))
    a2.emit(enc_adr(a2.pc(), str_disp_va, 3))
    a2.emit(enc_movz(4, len(DISPLAY_NAME)))
    a2.emit(enc_stp(3, 4, 2, 0x8))
    a2.label("ret")
    a2.emit(ENC_RET)
    insns2 = a2.finish()

    # --- Routine 3: hook_orchestrator_json (in-place JSON rewrite before json.Unmarshal) ---
    # Called at parseOrchestratorRoles right before `orr x6, xzr, #0x1; mov x7, x6; bl json.Unmarshal`
    # Preserves: x0 (buf.ptr), x2 (buf.cap), x3, x4, x5. Updates: x1 (buf.len). Clobbers: x6..x15.
    hook_orch_va = hook_disp_va + len(insns2) * 4
    a3 = Arm64Asm(hook_orch_va)
    a3.defer(lambda va, lb: enc_cbz(va, lb["done"], 0))
    a3.emit(enc_cmp_imm(1, 20))
    a3.defer(lambda va, lb: enc_b_cond(va, lb["done"], COND_LT))

    # Idempotency check: scan buf for 8-byte substring "3.8-flas" (at str_model_va + 7)
    a3.emit(enc_adr(a3.pc(), str_model_va + 7, 7))
    a3.emit(enc_ldr_uoff(8, 7, 0))                               # x8 = *(u64*)"3.8-flas"
    a3.emit(enc_sub_imm(9, 1, 8))                                # limit = len - 8
    a3.emit(enc_movz(10, 0))                                     # i = 0
    a3.label("chk_loop")
    a3.emit(enc_cmp_reg(10, 9))
    a3.defer(lambda va, lb: enc_b_cond(va, lb["compact_init"], COND_GT))
    a3.emit(enc_ldr_reg(11, 0, 10))
    a3.emit(enc_cmp_reg(11, 8))
    a3.defer(lambda va, lb: enc_b_cond(va, lb["done"], COND_EQ))
    a3.emit(enc_add_imm(10, 10, 1))
    a3.defer(lambda va, lb: enc_b(va, lb["chk_loop"]))

    # Pass 1: strip whitespace outside JSON strings in-place (x9 = r, x10 = w, x11 = in_str)
    a3.label("compact_init")
    a3.emit(enc_movz(9, 0))
    a3.emit(enc_movz(10, 0))
    a3.emit(enc_movz(11, 0))
    a3.label("cmp_loop")
    a3.emit(enc_cmp_reg(9, 1))
    a3.defer(lambda va, lb: enc_b_cond(va, lb["cmp_done"], COND_GE))
    a3.emit(enc_ldrb_reg(12, 0, 9))                              # c = buf[r]
    a3.emit(enc_cmp_imm(12, 0x22))                               # '"'
    a3.defer(lambda va, lb: enc_b_cond(va, lb["not_quote"], COND_NE))
    a3.emit(enc_eor_imm1(11, 11))                                # in_str ^= 1
    a3.defer(lambda va, lb: enc_b(va, lb["keep"]))
    a3.label("not_quote")
    a3.defer(lambda va, lb: enc_cbz(va, lb["keep"], 11, nz=True))  # if in_str -> keep
    a3.emit(enc_cmp_imm(12, 0x20))                               # ' '
    a3.defer(lambda va, lb: enc_b_cond(va, lb["skip"], COND_EQ))
    a3.emit(enc_cmp_imm(12, 0x0A))                               # '\n'
    a3.defer(lambda va, lb: enc_b_cond(va, lb["skip"], COND_EQ))
    a3.emit(enc_cmp_imm(12, 0x0D))                               # '\r'
    a3.defer(lambda va, lb: enc_b_cond(va, lb["skip"], COND_EQ))
    a3.emit(enc_cmp_imm(12, 0x09))                               # '\t'
    a3.defer(lambda va, lb: enc_b_cond(va, lb["skip"], COND_EQ))
    a3.label("keep")
    a3.emit(enc_strb_reg(12, 0, 10))
    a3.emit(enc_add_imm(10, 10, 1))
    a3.label("skip")
    a3.emit(enc_add_imm(9, 9, 1))
    a3.defer(lambda va, lb: enc_b(va, lb["cmp_loop"]))

    # Count non-empty string-array closings: buf[i] == ']' and buf[i-1] == '"'
    # x10 = w (compacted len); update x1 = w first so buf stays valid even if cap check fails
    a3.label("cmp_done")
    a3.emit(enc_mov_reg(1, 10))
    a3.emit(enc_movz(9, 1))                                      # i = 1
    a3.emit(enc_movz(11, 0))                                     # add_bytes = 0
    a3.label("cnt_loop")
    a3.emit(enc_cmp_reg(9, 10))
    a3.defer(lambda va, lb: enc_b_cond(va, lb["cnt_done"], COND_GE))
    a3.emit(enc_ldrb_reg(12, 0, 9))
    a3.emit(enc_cmp_imm(12, 0x5D))                               # ']'
    a3.defer(lambda va, lb: enc_b_cond(va, lb["cnt_next"], COND_NE))
    a3.emit(enc_sub_imm(13, 9, 1))
    a3.emit(enc_ldrb_reg(14, 0, 13))
    a3.emit(enc_cmp_imm(14, 0x22))                               # '"'
    a3.defer(lambda va, lb: enc_b_cond(va, lb["cnt_next"], COND_NE))
    a3.emit(enc_add_imm(11, 11, len(INSERT_ENTRY)))              # add_bytes += 26
    a3.label("cnt_next")
    a3.emit(enc_add_imm(9, 9, 1))
    a3.defer(lambda va, lb: enc_b(va, lb["cnt_loop"]))

    # Verify count > 0 and w + add_bytes <= cap (x2)
    a3.label("cnt_done")
    a3.defer(lambda va, lb: enc_cbz(va, lb["done"], 11))
    a3.emit(enc_add_reg(12, 10, 11))                             # new_len = w + add_bytes
    a3.emit(enc_cmp_reg(12, 2))
    a3.defer(lambda va, lb: enc_b_cond(va, lb["done"], COND_GT))

    # Pass 2: backward expand from r=w (x9) to dst=new_len (x13)
    a3.emit(enc_adr(a3.pc(), str_insert_va, 7))                  # x7 = &',"gemini-3.8-flash-tiered"'
    a3.emit(enc_mov_reg(9, 10))                                  # r = w
    a3.emit(enc_mov_reg(13, 12))                                 # dst = new_len
    a3.emit(enc_mov_reg(1, 12))                                  # buf.len = new_len
    a3.label("exp_loop")
    a3.defer(lambda va, lb: enc_cbz(va, lb["done"], 9))
    a3.emit(enc_sub_imm(9, 9, 1))
    a3.emit(enc_ldrb_reg(14, 0, 9))                              # c = buf[r]
    a3.emit(enc_sub_imm(13, 13, 1))
    a3.emit(enc_strb_reg(14, 0, 13))                             # buf[dst] = c
    a3.emit(enc_cmp_imm(14, 0x5D))                               # ']'
    a3.defer(lambda va, lb: enc_b_cond(va, lb["exp_loop"], COND_NE))
    a3.defer(lambda va, lb: enc_cbz(va, lb["exp_loop"], 9))
    a3.emit(enc_sub_imm(15, 9, 1))
    a3.emit(enc_ldrb_reg(14, 0, 15))
    a3.emit(enc_cmp_imm(14, 0x22))                               # '"'
    a3.defer(lambda va, lb: enc_b_cond(va, lb["exp_loop"], COND_NE))
    # Copy INSERT_ENTRY (26 bytes) backwards into buf[dst-26..dst]
    a3.emit(enc_movz(15, len(INSERT_ENTRY)))
    a3.label("ins_loop")
    a3.defer(lambda va, lb: enc_cbz(va, lb["exp_loop"], 15))
    a3.emit(enc_sub_imm(15, 15, 1))
    a3.emit(enc_ldrb_reg(14, 7, 15))
    a3.emit(enc_sub_imm(13, 13, 1))
    a3.emit(enc_strb_reg(14, 0, 13))
    a3.defer(lambda va, lb: enc_b(va, lb["ins_loop"]))

    a3.label("done")
    a3.emit(ENC_ORR_X6_XZR_1)                                    # displaced instruction
    a3.emit(ENC_RET)
    insns3 = a3.finish()

    blob = bytearray(header)
    for w in insns1 + insns2 + insns3:
        blob += struct.pack("<I", w)
    return bytes(blob), hook_fetch_va, hook_disp_va, hook_orch_va


# ---------------------------------------------------------------------------
# Locate hook sites inside functions by exact instruction signature
# ---------------------------------------------------------------------------

def _cbz_x1_target_off(word: int, off: int) -> int | None:
    if (word & 0xFF00001F) not in (0xB4000001, 0x34000001):
        return None
    imm19 = (word >> 5) & 0x7FFFF
    if imm19 & 0x40000:
        imm19 -= 0x80000
    return off + (imm19 << 2)


def _str_x0_sp_offset(word: int) -> int | None:
    # str x0, [sp, #imm] (unsigned scaled offset)
    if (word & 0xFFC003FF) != 0xF90003E0:
        return None
    return ((word >> 10) & 0xFFF) * 8


def _resolve_existing_entry_variant(
    data: bytes,
    macho: MachoInfo,
    site_fileoff: int,
    site_word: int,
) -> str | None:
    """Recover the entry_store variant from a hook site already patched to BL."""
    if (site_word & 0xFC000000) != 0x94000000:
        return None
    site_va = macho.text_vmaddr + (site_fileoff - macho.text_fileoff)
    hook_va = decode_bl_target(site_va, site_word)
    if hook_va is None:
        return None
    hook_off = va_to_fileoff(macho, hook_va)
    if hook_off is None:
        return None
    veneer_target = decode_veneer_target(data, hook_off, hook_va)
    if veneer_target is not None:
        hook_va = veneer_target
        hook_off = va_to_fileoff(macho, hook_va)
        if hook_off is None:
            return None
    cave_off = hook_off - 0x80
    if cave_off < 0 or data[cave_off:cave_off + len(CAVE_MAGIC)] != CAVE_MAGIC:
        return None
    scan_end = min(hook_off + 0x400, len(data) - 8)
    for pos in range(hook_off, scan_end, 4):
        store_off = _str_x0_sp_offset(_u32(data, pos))
        if store_off is not None and _u32(data, pos + 4) == ENC_RET:
            return f"entry_store:{store_off:#x}"
    return None


def find_fetch_hook_site(data: bytes, macho: MachoInfo, entryoff: int, size: int) -> tuple[int, int, bool, str]:
    fstart = macho.text_fileoff + entryoff
    fend = fstart + size
    tail_sig = struct.pack("<II", 0xAA1F03E2, 0xF85F83FD)
    idx = data.find(tail_sig, fstart, fend)
    if idx >= fstart + 4:
        site_fileoff = idx - 4
        orig_word = _u32(data, site_fileoff)
        already = (orig_word & 0xFC000000) == 0x94000000
        if not already and orig_word != ENC_MOV_X1_XZR:
            raise PatchError(f"Unexpected instruction at fetchAvailableModels hook site: 0x{orig_word:08x}")
        site_va = macho.text_vmaddr + (site_fileoff - macho.text_fileoff)
        return site_fileoff, site_va, already, "legacy"

    # agy >= 1.5.28 return shape:
    #   ldp  x1, x2, [sp, #0x50]
    #   ldr  x0, [sp, #0x60]      <- hook site (displaced into the cave prelude)
    #   ldur x29, [sp, #-8]
    #   ldr  x30, [sp], #0xa0
    #   ret
    lead = struct.pack("<I", 0xA9450BE1)
    rest = struct.pack("<III", 0xF85F83FD, 0xF84A07FE, 0xD65F03C0)
    # Success path is preceded by `str x0,[sp,#0x60]; stp xzr,xzr,[sp,#0x50]`;
    # the early error-return path uses `str xzr,...; stp x1,x2,...` instead.
    success_marker = struct.pack("<II", 0xF90033E0, 0xA9057FFF)
    fallback: tuple[int, int, bool, str] | None = None
    pos = fstart
    while pos + 20 <= fend:
        i = data.find(lead, pos, fend)
        if i < 0:
            break
        if i + 20 <= fend and data[i + 8:i + 20] == rest:
            site_fileoff = i + 4
            orig_word = _u32(data, site_fileoff)
            already = (orig_word & 0xFC000000) == 0x94000000
            if already or orig_word == 0xF94033E0:  # ldr x0, [sp, #0x60]
                site_va = macho.text_vmaddr + (site_fileoff - macho.text_fileoff)
                hit = (site_fileoff, site_va, already, "ldr_sp60")
                pre = data[max(fstart, i - 0x40):i]
                if success_marker in pre:
                    return hit
                if fallback is None:
                    fallback = hit
        pos = i + 4

    if fallback is not None:
        return fallback

    # agy >= 1.5.32: `fetchAvailableModelsEntry` checks the error returned by
    # `fetchServedModels` with `cbz x1, success`, then stores the response
    # pointer with `str x0, [sp, #imm]` on the success path.
    for off in range(fstart, fend - 4, 4):
        tgt = _cbz_x1_target_off(_u32(data, off), off)
        if tgt is None or not (fstart <= tgt < fend):
            continue
        tw = _u32(data, tgt)
        store_off = _str_x0_sp_offset(tw)
        if store_off is not None:
            site_va = macho.text_vmaddr + (tgt - macho.text_fileoff)
            return tgt, site_va, False, f"entry_store:{store_off:#x}"
        if (tw & 0xFC000000) == 0x94000000:
            variant = _resolve_existing_entry_variant(data, macho, tgt, tw)
            if variant is not None:
                site_va = macho.text_vmaddr + (tgt - macho.text_fileoff)
                return tgt, site_va, True, variant

    raise PatchError("Could not locate fetchAvailableModels return site")


def find_disp_hook_site(data: bytes, macho: MachoInfo, entryoff: int, size: int) -> tuple[int, int, bool]:
    fstart = macho.text_fileoff + entryoff
    fend = fstart + min(size, 0x80)
    expected_ldp = enc_ldp(3, 4, 2, 0x8)
    for off in range(fstart, fend - 12, 4):
        w0 = _u32(data, off)
        w1 = _u32(data, off + 4)
        w2 = _u32(data, off + 8)
        # cbz x2, +small_pos ; ldp x3, x4, [x2, #8] (或既有 BL) ; b +small_pos
        is_cbz_x2 = (w0 & 0xFF00001F) == 0xB4000002
        is_b_fwd = (w2 & 0xFC000000) == 0x14000000 and (w2 & 0x02000000) == 0
        if not (is_cbz_x2 and is_b_fwd):
            continue
        already = (w1 & 0xFC000000) == 0x94000000
        if not already and w1 != expected_ldp:
            continue
        site_fileoff = off + 4
        site_va = macho.text_vmaddr + (site_fileoff - macho.text_fileoff)
        return site_fileoff, site_va, already
    raise PatchError("Could not locate modelDetailsToClientModelConfig DisplayName load site")


def find_orch_hook_site(data: bytes, macho: MachoInfo, entryoff: int, size: int) -> tuple[int, int, bool]:
    """Find `orr x6, xzr, #0x1; mov x7, x6; bl json.Unmarshal` in store.parseOrchestratorRoles."""
    fstart = macho.text_fileoff + entryoff
    fend = fstart + size
    mov_x7_x6 = 0xAA0603E7
    for off in range(fstart, fend - 12, 4):
        w0 = _u32(data, off)
        w1 = _u32(data, off + 4)
        w2 = _u32(data, off + 8)
        if w1 == mov_x7_x6 and (w2 & 0xFC000000) == 0x94000000:
            already = (w0 & 0xFC000000) == 0x94000000
            if not already and w0 != ENC_ORR_X6_XZR_1:
                continue
            site_va = macho.text_vmaddr + (off - macho.text_fileoff)
            return off, site_va, already
    raise PatchError("Could not locate store.parseOrchestratorRoles Unmarshal hook site")


# ---------------------------------------------------------------------------
# Trampoline (veneer) allocation for ARM64 branches beyond ±128MB
# ---------------------------------------------------------------------------

def _is_unconditional_terminator(word: int) -> bool:
    return (
        word == ENC_RET
        or (word & 0xFC000000) == 0x14000000  # B imm26
        or (word & 0xFFFFFC1F) == 0xD61F0000  # BR Xn
    )


def _in_adrp_range(from_va: int, to_va: int) -> bool:
    page_delta = ((to_va & ~0xFFF) - (from_va & ~0xFFF)) >> 12
    return -(1 << 20) <= page_delta < (1 << 20)


def _collect_pclntab_func_ranges(data: bytes, macho: MachoInfo) -> list[tuple[int, int]]:
    base, nfunc = find_pclntab(data)
    pcln = base + _u64(data, base + 64)
    text_off = macho.text_fileoff
    ranges: list[tuple[int, int]] = []
    for i in range(nfunc):
        e0 = _u32(data, pcln + i * 8)
        e1 = _u32(data, pcln + (i + 1) * 8)
        if e1 > e0:
            ranges.append((text_off + e0, text_off + e1))
    return ranges


def _overlaps(claimed: list[tuple[int, int]], start: int, size: int) -> bool:
    end = start + size
    return any(not (end <= c_start or start >= c_end) for c_start, c_end in claimed)


def _find_gap_veneer_slot(
    data: bytes,
    macho: MachoInfo,
    site_va: int,
    target_va: int,
    claimed: list[tuple[int, int]],
) -> tuple[int, int] | None:
    best: tuple[int, int, int] | None = None
    for gap_start, gap_end in macho.text_gaps:
        aligned_start = (gap_start + 3) & ~3
        cand = (gap_end & ~3) - VENEER_SIZE
        # 从间隙末尾向低地址切割，远离 header load commands 末尾
        while cand >= aligned_start:
            if not _overlaps(claimed, cand, VENEER_SIZE) and not any(data[cand:cand + VENEER_SIZE]):
                slot_va = fileoff_to_va(macho, cand)
                if in_b_range(site_va, slot_va) and _in_adrp_range(slot_va, target_va):
                    dist = abs(slot_va - site_va)
                    if best is None or dist < best[0]:
                        best = (dist, cand, slot_va)
                    break
            cand -= 4
    return (best[1], best[2]) if best is not None else None


def _is_valid_func_pad_slot(
    data: bytes,
    macho: MachoInfo,
    fstart: int,
    fend: int,
    site_va: int,
    target_va: int,
    claimed: list[tuple[int, int]],
) -> tuple[int, int] | None:
    slot_off = fend - VENEER_SIZE
    if slot_off % 4 != 0 or slot_off < fstart + 4:
        return None
    if _overlaps(claimed, slot_off, VENEER_SIZE) or any(data[slot_off:fend]):
        return None
    # 严格校验：零填充前一条非零指令必须是无条件控制流终结指令（RET / B / BR）
    scan = slot_off - 4
    while scan >= fstart and _u32(data, scan) == 0:
        scan -= 4
    if scan < fstart or not _is_unconditional_terminator(_u32(data, scan)):
        return None
    slot_va = fileoff_to_va(macho, slot_off)
    if not (in_b_range(site_va, slot_va) and _in_adrp_range(slot_va, target_va)):
        return None
    return slot_off, slot_va


def _find_func_pad_veneer_slot(
    data: bytes,
    macho: MachoInfo,
    site_va: int,
    target_va: int,
    claimed: list[tuple[int, int]],
    func_ranges: list[tuple[int, int]],
) -> tuple[int, int] | None:
    best: tuple[int, int, int] | None = None
    for fstart, fend in func_ranges:
        slot = _is_valid_func_pad_slot(data, macho, fstart, fend, site_va, target_va, claimed)
        if slot is None:
            continue
        dist = abs(slot[1] - site_va)
        if best is None or dist < best[0]:
            best = (dist, slot[0], slot[1])
    return (best[1], best[2]) if best is not None else None


def _try_reuse_veneer(
    data: bytes,
    macho: MachoInfo,
    site_off: int,
    site_va: int,
    cave_va: int,
    cave_len: int,
    claimed: list[tuple[int, int]],
) -> tuple[int, int] | None:
    existing_va = decode_bl_target(site_va, _u32(data, site_off))
    if existing_va is None or not in_b_range(site_va, existing_va):
        return None
    existing_off = va_to_fileoff(macho, existing_va)
    if existing_off is None or existing_off % 4 != 0 or _overlaps(claimed, existing_off, VENEER_SIZE):
        return None
    old_target = decode_veneer_target(data, existing_off, existing_va)
    if old_target is not None and cave_va <= old_target < cave_va + max(cave_len, 0x1000):
        return existing_off, existing_va
    return None


def _plan_single_hook(
    data: bytes,
    macho: MachoInfo,
    cave_va: int,
    cave_len: int,
    hook: tuple[str, int, int, int, bool],
    claimed: list[tuple[int, int]],
    func_ranges_ref: list[list[tuple[int, int]] | None],
) -> HookPlan:
    name, site_off, site_va, target_va, already = hook
    if in_b_range(site_va, target_va):
        return HookPlan(
            name=name,
            site_off=site_off,
            site_va=site_va,
            target_va=target_va,
            already=already,
            mode="direct",
            bl_word=enc_b(site_va, target_va, link=True),
            tramp_off=None,
            tramp_va=None,
            veneer_bytes=None,
        )

    slot = _try_reuse_veneer(data, macho, site_off, site_va, cave_va, cave_len, claimed) if already else None
    if slot is None:
        slot = _find_gap_veneer_slot(data, macho, site_va, target_va, claimed)
    if slot is None:
        ranges = func_ranges_ref[0]
        if ranges is None:
            ranges = _collect_pclntab_func_ranges(data, macho)
            func_ranges_ref[0] = ranges
        slot = _find_func_pad_veneer_slot(data, macho, site_va, target_va, claimed, ranges)
    if slot is None:
        delta = target_va - site_va
        raise PatchError(
            f"Cannot allocate ARM64 veneer for {name} (0x{site_va:x} -> 0x{target_va:x}, delta={delta:#x})"
        )

    tramp_off, tramp_va = slot
    claimed.append((tramp_off, tramp_off + VENEER_SIZE))
    return HookPlan(
        name=name,
        site_off=site_off,
        site_va=site_va,
        target_va=target_va,
        already=already,
        mode="veneer",
        bl_word=enc_b(site_va, tramp_va, link=True),
        tramp_off=tramp_off,
        tramp_va=tramp_va,
        veneer_bytes=encode_veneer(tramp_va, target_va),
    )


def plan_hook_calls(
    data: bytes,
    macho: MachoInfo,
    cave_off: int,
    cave_len: int,
    cave_va: int,
    hooks: list[tuple[str, int, int, int, bool]],
) -> tuple[HookPlan, ...]:
    """为每个 hook 规划直跳或 12B ADRP+ADD+BR 跳板，并完成所有指令编码校验."""
    claimed: list[tuple[int, int]] = [(cave_off, cave_off + cave_len)]
    func_ranges_ref: list[list[tuple[int, int]] | None] = [None]
    return tuple(_plan_single_hook(data, macho, cave_va, cave_len, h, claimed, func_ranges_ref) for h in hooks)


def _locate_fetch_symbol(data: bytes) -> tuple[int, int, str]:
    for sym in (SYM_FETCH, SYM_FETCH_ENTRY):
        try:
            return locate_symbols(data, [sym])[sym]
        except PatchError:
            continue
    raise PatchError(f"Missing Go symbols in binary: {[SYM_FETCH, SYM_FETCH_ENTRY]}")


def patch_binary(raw: bytes) -> PatchResult:
    """纯函数公共入口：解析 arm64 Mach-O 并生成完整补丁字节与状态摘要."""
    macho = parse_macho_arm64(raw)
    fetch_sym = _locate_fetch_symbol(raw)
    syms = locate_symbols(raw, [SYM_TO_CONFIG, SYM_ORCH_ROLES])
    fetch_off, fetch_va, fetch_patched, fetch_variant = find_fetch_hook_site(raw, macho, *fetch_sym[:2])
    cave_off, cave_exists = find_text_cave(raw, macho, needed_bytes=len(build_cave_blob(0, fetch_variant)[0]))
    cave_va = fileoff_to_va(macho, cave_off)

    disp_off, disp_va, disp_patched = find_disp_hook_site(raw, macho, *syms[SYM_TO_CONFIG][:2])
    orch_off, orch_va, orch_patched = find_orch_hook_site(raw, macho, *syms[SYM_ORCH_ROLES][:2])

    blob, hook_fetch_va, hook_disp_va, hook_orch_va = build_cave_blob(cave_va, fetch_variant)
    plans = plan_hook_calls(
        raw,
        macho,
        cave_off,
        len(blob),
        cave_va,
        [
            ("fetchAvailable", fetch_off, fetch_va, hook_fetch_va, fetch_patched),
            ("modelDetailsToCfg", disp_off, disp_va, hook_disp_va, disp_patched),
            ("parseOrchRoles", orch_off, orch_va, hook_orch_va, orch_patched),
        ],
    )

    buf = bytearray(raw)
    roles_off, roles_len, roles_changed = patch_orchestrator_roles_json(buf)
    buf[cave_off:cave_off + len(blob)] = blob
    for p in plans:
        if p.veneer_bytes is not None and p.tramp_off is not None:
            buf[p.tramp_off:p.tramp_off + VENEER_SIZE] = p.veneer_bytes
        struct.pack_into("<I", buf, p.site_off, p.bl_word)

    patched_bytes = bytes(buf)
    unchanged = patched_bytes == raw
    all_patched = cave_exists and fetch_patched and disp_patched and orch_patched and (not roles_changed)
    is_fresh = not (cave_exists or fetch_patched or disp_patched or orch_patched)
    return PatchResult(
        buf=patched_bytes,
        unchanged=unchanged,
        patched=all_patched and unchanged,
        is_fresh=is_fresh,
        cave_off=cave_off,
        cave_va=cave_va,
        cave_size=len(blob),
        cave_exists=cave_exists,
        hooks=plans,
        roles_off=roles_off,
        roles_len=roles_len,
        roles_changed=roles_changed,
    )


def _find_roles_json_span(buf: bytearray) -> tuple[int, int]:
    start = -1
    key_len = 0
    for key in (b'"orchestrator-model-roles": "', b'"orchestrator-model-roles":"'):
        start = buf.find(key)
        if start >= 0:
            key_len = len(key)
            break
    if start < 0:
        raise PatchError("Embedded orchestrator-model-roles string not found")
    val_start = start + key_len
    i = val_start
    while i < len(buf):
        if buf[i] == 0x5C:
            i += 2
            continue
        if buf[i] == 0x22:
            return val_start, i
        i += 1
    raise PatchError("Unterminated orchestrator-model-roles JSON string")


def patch_orchestrator_roles_json(buf: bytearray) -> tuple[int, int, bool]:
    """In-place same-length patch of embedded `orchestrator-model-roles` JSON string."""
    val_start, val_end = _find_roles_json_span(buf)
    orig_raw = bytes(buf[val_start:val_end])
    inner_str = json.loads(b'"' + orig_raw + b'"')
    roles = json.loads(inner_str)
    if (
        not isinstance(roles, dict)
        or not isinstance(roles.get("orchestrators"), list)
        or not isinstance(roles.get("executors"), list)
    ):
        raise PatchError("Unexpected orchestrator-model-roles JSON structure")

    target_id = MODEL_ID.decode("ascii")
    changed = False
    for field in ("orchestrators", "executors"):
        if target_id not in roles[field]:
            roles[field].append(target_id)
            changed = True
    if not changed:
        return val_start, len(orig_raw), False

    compact_inner = json.dumps(roles, separators=(",", ":"))
    encoded_outer = json.dumps(compact_inner).encode("ascii")[1:-1]
    if len(encoded_outer) > len(orig_raw):
        raise PatchError(
            f"Patched orchestrator-model-roles ({len(encoded_outer)}B) exceeds original slot ({len(orig_raw)}B)"
        )
    padded = encoded_outer + b" " * (len(orig_raw) - len(encoded_outer))
    verify_roles = json.loads(json.loads(b'"' + padded + b'"'))
    if target_id not in verify_roles["orchestrators"] or target_id not in verify_roles["executors"]:
        raise PatchError("Failed to verify patched orchestrator-model-roles JSON")
    buf[val_start:val_end] = padded
    return val_start, len(orig_raw), True


def _run_codesign(
    args: list[str],
    *,
    check: bool = False,
    capture_output: bool = False,
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(  # noqa: S603
        [CODESIGN_BIN, *args],
        check=check,
        capture_output=capture_output,
    )


def extract_entitlements_xml(path: str) -> bytes | None:
    if sys.platform != "darwin":
        return None
    res = _run_codesign(["-d", "--entitlements", "-", "--xml", path], capture_output=True)
    if res.returncode == 0 and res.stdout.lstrip().startswith(b"<?xml"):
        return res.stdout
    return None


def read_codesign_pagesize(path: str) -> int | None:
    if sys.platform != "darwin":
        return None
    res = _run_codesign(["-dv", "--verbose=4", path], capture_output=True)
    combined = res.stdout.decode("utf-8", "replace") + "\n" + res.stderr.decode("utf-8", "replace")
    m = re.search(r"Page size=(\d+)", combined)
    return int(m.group(1)) if m else None


def verify_codesign(path: str) -> bool:
    if sys.platform != "darwin":
        return True
    return _run_codesign(["--verify", path], capture_output=True).returncode == 0


def codesign_adhoc(path: str, entitlements_source: str | None = None) -> None:
    if sys.platform != "darwin":
        return
    ent_xml = extract_entitlements_xml(entitlements_source or path)
    ent_path: str | None = None
    try:
        cmd = ["-f", "-s", "-", "--options", "runtime", "--pagesize", str(ARM64_PAGESIZE)]
        if ent_xml:
            fd, ent_path = tempfile.mkstemp(prefix="agy-ent-", suffix=".plist")
            try:
                os.write(fd, ent_xml)
            finally:
                os.close(fd)
            cmd.extend(["--entitlements", ent_path])
        cmd.append(path)
        _run_codesign(cmd, check=True)
        _run_codesign(["--verify", path], check=True)
    finally:
        if ent_path and os.path.exists(ent_path):
            try:
                os.unlink(ent_path)
            except OSError:
                pass


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _atomic_write_and_sign(
    target_path: str,
    buf: bytes | bytearray,
    mode: int,
    entitlements_source: str | None = None,
) -> None:
    tmp_path = f"{target_path}.patching.{os.getpid()}"
    try:
        with open(tmp_path, "wb") as f:
            f.write(buf)
        os.chmod(tmp_path, mode)
        codesign_adhoc(tmp_path, entitlements_source=entitlements_source)
        os.replace(tmp_path, target_path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _restore_binary(bin_path: str, bak_path: str) -> None:
    if not os.path.exists(bak_path):
        raise PatchError(f"Backup not found: {bak_path}")
    tmp_path = f"{bin_path}.restoring.{os.getpid()}"
    try:
        shutil.copy2(bak_path, tmp_path)
        os.replace(tmp_path, bin_path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    _emit(f"Restored {bin_path} from {bak_path} (sha256={sha256_file(bin_path)[:16]})")


def _print_plan(bin_path: str, raw_len: int, raw_sha: str, res: PatchResult) -> None:
    _emit(f"Binary: {bin_path} ({raw_len} bytes, sha256={raw_sha})")
    _emit(
        f"  __TEXT cave       : file=0x{res.cave_off:x} va=0x{res.cave_va:x}"
        f" size={res.cave_size}B (exists={res.cave_exists})"
    )
    for h in res.hooks:
        via = f" via veneer=0x{h.tramp_va:x}" if h.mode == "veneer" and h.tramp_va is not None else " (direct)"
        _emit(
            f"  {h.name:18s}: file=0x{h.site_off:x} va=0x{h.site_va:x}"
            f" -> hook=0x{h.target_va:x}{via} (patched={h.already})"
        )
    _emit(f"  orchestrator-roles: file=0x{res.roles_off:x} len={res.roles_len}B (will_change={res.roles_changed})")


def _apply_to_disk(
    bin_path: str,
    bak_path: str,
    res: PatchResult,
    summary: dict[str, object],
    *,
    in_place: bool,
    json_mode: bool,
) -> None:
    mode = os.stat(bin_path).st_mode
    if not in_place:
        out_path = bin_path + ".patched"
        _atomic_write_and_sign(out_path, res.buf, mode, entitlements_source=bin_path)
        new_sha = sha256_file(out_path)[:16]
        if json_mode:
            payload = {**summary, "status": "written", "output": out_path, "sha256": new_sha}
            _emit(json.dumps(payload, ensure_ascii=False))
        else:
            _emit(f"Wrote patched binary: {out_path} (sha256={new_sha})")
        return

    if res.unchanged and verify_codesign(bin_path):
        ps = read_codesign_pagesize(bin_path)
        if ps is None or ps >= ARM64_PAGESIZE:
            if json_mode:
                _emit(json.dumps({**summary, "status": "unchanged"}, ensure_ascii=False))
            else:
                _emit(f"Already patched & validly signed: {bin_path} (sha256={summary['sha256']})")
            return

    if not os.path.exists(bak_path) or res.is_fresh:
        shutil.copy2(bin_path, bak_path)
        if not json_mode:
            _emit(f"Backup saved: {bak_path}")
    _atomic_write_and_sign(bin_path, res.buf, mode, entitlements_source=bin_path)
    new_sha = sha256_file(bin_path)[:16]
    if json_mode:
        _emit(json.dumps({**summary, "status": "patched", "patched": True, "sha256": new_sha}, ensure_ascii=False))
    else:
        _emit(f"Patched & re-signed in place: {bin_path} (sha256={new_sha})")


def main() -> None:
    ap = argparse.ArgumentParser(description="Unlock gemini-3.8-flash-tiered in agy CLI (main + Orchestrator)")
    ap.add_argument("--binary", required=True, help="Path to agy binary (e.g. ~/.local/bin/agy)")
    ap.add_argument("--locate", action="store_true", help="Inspect offsets and verify branch/veneer plan only")
    ap.add_argument("--in-place", action="store_true", help="Patch binary in place (creates .flash-bak if absent)")
    ap.add_argument("--restore", action="store_true", help="Restore original binary from .flash-bak backup")
    ap.add_argument("--json", action="store_true", help="Print machine-readable JSON summary")
    args = ap.parse_args()

    bin_path = os.path.realpath(os.path.expanduser(args.binary))
    bak_path = bin_path + ".flash-bak"
    if args.restore:
        _restore_binary(bin_path, bak_path)
        return

    with open(bin_path, "rb") as f:
        raw = f.read()
    raw_sha = hashlib.sha256(raw).hexdigest()[:16]
    res = patch_binary(raw)
    summary = res.to_summary(bin_path, len(raw), raw_sha)

    if not args.json:
        _print_plan(bin_path, len(raw), raw_sha, res)
    if args.locate:
        if args.json:
            _emit(json.dumps(summary, ensure_ascii=False))
        return

    _apply_to_disk(bin_path, bak_path, res, summary, in_place=bool(args.in_place), json_mode=bool(args.json))


if __name__ == "__main__":
    try:
        main()
    except PatchError as e:
        _emit(f"ERROR: {e}", stderr=True)
        sys.exit(1)

#!/usr/bin/env python3
"""Unlock hidden `gemini-3.8-flash-tiered` (MODEL_PLACEHOLDER_M322) in `agy` CLI
and expose it in both the main model picker and Orchestrator (planner/executor).

Verified target: macOS arm64 `agy` 1.5.20 (unstripped Go Mach-O binary).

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
import hashlib
import json
import os
import shutil
import struct
import subprocess
import sys

PCLNTAB_MAGIC = 0xFFFFFFF1
MODEL_ID = b"gemini-3.8-flash-tiered"
INSERT_ENTRY = b',"' + MODEL_ID + b'"'  # 26 bytes: ,"gemini-3.8-flash-tiered"
DISPLAY_NAME = b"Gemini 3.8 Flash"
CAVE_MAGIC = b"AGY_FLASH_M322_V2\x00"

SYM_FETCH = "codeassistclient.(*CodeAssistClient).fetchAvailableModels"
SYM_TO_CONFIG = "codeassistclient.modelDetailsToClientModelConfig"
SYM_ORCH_ROLES = "store.parseOrchestratorRoles"


class PatchError(Exception):
    pass


# ---------------------------------------------------------------------------
# Mach-O & Go pclntab parsing
# ---------------------------------------------------------------------------

def parse_macho_arm64(data: bytes) -> dict[str, int]:
    if data[:4] != b"\xcf\xfa\xed\xfe":
        raise PatchError("Only 64-bit little-endian Mach-O is supported")
    cputype = struct.unpack_from("<I", data, 4)[0]
    if cputype != 0x0100000C:
        raise PatchError(f"Only arm64 Mach-O is supported (got cputype {cputype:#x})")
    ncmds = struct.unpack_from("<I", data, 16)[0]
    off = 32
    text_vmaddr: int | None = None
    text_fileoff: int | None = None
    text_size: int | None = None
    text_seg_end: int | None = None
    last_text_sect_end = 0
    for _ in range(ncmds):
        cmd, size = struct.unpack_from("<II", data, off)
        if cmd == 0x19:  # LC_SEGMENT_64
            segname = data[off + 8:off + 24].rstrip(b"\0")
            if segname == b"__TEXT":
                _seg_vmaddr, _seg_vmsize, seg_fileoff, seg_filesize = struct.unpack_from("<QQQQ", data, off + 24)
                text_seg_end = int(seg_fileoff) + int(seg_filesize)
                nsects = struct.unpack_from("<I", data, off + 64)[0]
                sect = off + 72
                for _ in range(nsects):
                    sname = data[sect:sect + 16].rstrip(b"\0")
                    s_addr, s_size, s_off = struct.unpack_from("<QQI", data, sect + 32)
                    if int(s_off) + int(s_size) > last_text_sect_end:
                        last_text_sect_end = int(s_off) + int(s_size)
                    if sname == b"__text":
                        text_vmaddr, text_size, text_fileoff = int(s_addr), int(s_size), int(s_off)
                    sect += 80
        off += size
    if text_vmaddr is None or text_fileoff is None or text_size is None or text_seg_end is None:
        raise PatchError("Mach-O __TEXT/__text not found")
    return {
        "text_vmaddr": text_vmaddr,
        "text_fileoff": text_fileoff,
        "text_size": text_size,
        "text_seg_end": text_seg_end,
        "last_text_sect_end": last_text_sect_end,
    }


def find_pclntab(data: bytes):
    magic = struct.pack("<I", PCLNTAB_MAGIC)
    pos = 0
    while True:
        i = data.find(magic + b"\x00\x00", pos)
        if i < 0:
            raise PatchError("Go pclntab not found")
        pos = i + 1
        if data[i + 6] != 4 or data[i + 7] != 8:
            continue
        nfunc = struct.unpack_from("<Q", data, i + 8)[0]
        if not 1000 < nfunc < 5_000_000:
            continue
        fn_off = struct.unpack_from("<Q", data, i + 32)[0]
        head = data[i + fn_off:i + fn_off + 16]
        if head and all(0x20 <= c < 0x7F for c in head):
            return i, nfunc


def locate_symbols(data: bytes, targets: list[str]):
    base, nfunc = find_pclntab(data)
    fnstart = base + struct.unpack_from("<Q", data, base + 32)[0]
    pcln = base + struct.unpack_from("<Q", data, base + 64)[0]
    found = {}
    for i in range(nfunc):
        entryoff, funcoff = struct.unpack_from("<II", data, pcln + i * 8)
        next_entryoff, _ = struct.unpack_from("<II", data, pcln + (i + 1) * 8)
        nameoff = struct.unpack_from("<i", data, pcln + funcoff + 4)[0]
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


def find_text_cave(data: bytes, macho: dict[str, int], needed_bytes: int = 768):
    for marker in (CAVE_MAGIC, b"AGY_FLASH_M322_V1\x00"):
        existing = data.find(marker, macho["last_text_sect_end"], macho["text_seg_end"])
        if existing >= 0:
            return existing, True
    cave = (macho["last_text_sect_end"] + 0x3F) & ~0x3F
    if cave + needed_bytes > macho["text_seg_end"]:
        raise PatchError("Not enough padding space at end of __TEXT segment")
    if any(b != 0 for b in data[cave:cave + needed_bytes]):
        raise PatchError(f"Expected zero padding at __TEXT cave 0x{cave:x}")
    return cave, False


# ---------------------------------------------------------------------------
# Minimal ARM64 instruction encoders
# ---------------------------------------------------------------------------

def enc_b(from_va: int, to_va: int, link: bool = False) -> int:
    delta = to_va - from_va
    if delta % 4 != 0 or not (-(1 << 27) <= delta < (1 << 27)):
        raise PatchError(f"ARM64 branch out of range: 0x{from_va:x} -> 0x{to_va:x} (delta={delta:#x})")
    imm26 = (delta >> 2) & 0x3FFFFFF
    return (0x94000000 if link else 0x14000000) | imm26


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
    assert off % 8 == 0 and -512 <= off <= 504
    imm7 = (off // 8) & 0x7F
    return 0xA9400000 | (imm7 << 15) | ((rt2 & 0x1F) << 10) | ((rn & 0x1F) << 5) | (rt1 & 0x1F)


def enc_stp(rt1: int, rt2: int, rn: int, off: int) -> int:
    assert off % 8 == 0 and -512 <= off <= 504
    imm7 = (off // 8) & 0x7F
    return 0xA9000000 | (imm7 << 15) | ((rt2 & 0x1F) << 10) | ((rn & 0x1F) << 5) | (rt1 & 0x1F)


def enc_ldr_uoff(rt: int, rn: int, off: int) -> int:
    assert off % 8 == 0 and 0 <= off <= 32760
    imm12 = (off // 8) & 0xFFF
    return 0xF9400000 | (imm12 << 10) | ((rn & 0x1F) << 5) | (rt & 0x1F)


def enc_str_uoff(rt: int, rn: int, off: int) -> int:
    assert off % 8 == 0 and 0 <= off <= 32760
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


def build_cave_blob(cave_va: int):
    """Assemble static strings + three pure-leaf ARM64 hooks at `cave_va`.

    Layout:
      +0x00: CAVE_MAGIC
      +0x20: "gemini-3.8-flash-tiered\0"
      +0x40: "Gemini 3.8 Flash\0"
      +0x60: ',"gemini-3.8-flash-tiered"\0' (26 bytes)
      +0x80: hook_fetch
      +0x..: hook_display_name
      +0x..: hook_orchestrator_json
    """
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
    a1.defer(lambda va, L: enc_cbz(va, L["done"], 0))
    a1.emit(enc_ldp(5, 6, 0, 0x20))                              # AgentModelSorts ptr, len
    a1.defer(lambda va, L: enc_cbz(va, L["done"], 5))
    a1.defer(lambda va, L: enc_cbz(va, L["done"], 6))
    a1.emit(enc_ldr_uoff(5, 5, 0))                               # sort0
    a1.defer(lambda va, L: enc_cbz(va, L["done"], 5))
    a1.emit(enc_ldp(6, 7, 5, 0x18))                              # sort0.Groups ptr, len
    a1.defer(lambda va, L: enc_cbz(va, L["done"], 6))
    a1.defer(lambda va, L: enc_cbz(va, L["done"], 7))
    a1.emit(enc_ldr_uoff(5, 6, 0))                               # group0
    a1.defer(lambda va, L: enc_cbz(va, L["done"], 5))
    a1.emit(enc_ldp(6, 7, 5, 0x18))                              # ModelIds ptr, len
    a1.emit(enc_ldr_uoff(8, 5, 0x28))                            # ModelIds cap
    a1.defer(lambda va, L: enc_cbz(va, L["done"], 6))
    a1.emit(enc_cmp_reg(7, 8))
    a1.defer(lambda va, L: enc_b_cond(va, L["done"], COND_GE))
    a1.emit(enc_adr(a1.pc(), str_model_va, 9))
    a1.emit(enc_ldr_uoff(10, 9, 0))                              # *(u64*)"gemini-3"
    a1.emit(enc_movz(11, 0))

    a1.label("loop")
    a1.emit(enc_cmp_reg(11, 7))
    a1.defer(lambda va, L: enc_b_cond(va, L["append"], COND_GE))
    a1.emit(enc_add_lsl(12, 6, 11, 4))
    a1.emit(enc_ldp(13, 14, 12, 0))
    a1.emit(enc_cmp_imm(14, len(MODEL_ID)))
    a1.defer(lambda va, L: enc_b_cond(va, L["next"], COND_NE))
    a1.defer(lambda va, L: enc_cbz(va, L["next"], 13))
    a1.emit(enc_ldr_uoff(15, 13, 0))
    a1.emit(enc_cmp_reg(15, 10))
    a1.defer(lambda va, L: enc_b_cond(va, L["done"], COND_EQ))

    a1.label("next")
    a1.emit(enc_add_imm(11, 11, 1))
    a1.defer(lambda va, L: enc_b(va, L["loop"]))

    a1.label("append")
    a1.emit(enc_add_lsl(12, 6, 7, 4))
    a1.emit(enc_movz(13, len(MODEL_ID)))
    a1.emit(enc_stp(9, 13, 12, 0))
    a1.emit(enc_add_imm(7, 7, 1))
    a1.emit(enc_str_uoff(7, 5, 0x20))

    a1.label("done")
    a1.emit(ENC_MOV_X1_XZR)
    a1.emit(ENC_RET)
    insns1 = a1.finish()

    # --- Routine 2: hook_display_name (set DisplayName = "Gemini 3.8 Flash") ---
    hook_disp_va = hook_fetch_va + len(insns1) * 4
    a2 = Arm64Asm(hook_disp_va)
    a2.emit(enc_ldp(3, 4, 2, 0x8))
    a2.defer(lambda va, L: enc_cbz(va, L["ret"], 4, nz=True))
    a2.emit(enc_cmp_imm(1, len(MODEL_ID)))
    a2.defer(lambda va, L: enc_b_cond(va, L["ret"], COND_NE))
    a2.defer(lambda va, L: enc_cbz(va, L["ret"], 0))
    a2.emit(enc_adr(a2.pc(), str_model_va, 5))
    a2.emit(enc_ldr_uoff(6, 5, 0))
    a2.emit(enc_ldr_uoff(7, 0, 0))
    a2.emit(enc_cmp_reg(7, 6))
    a2.defer(lambda va, L: enc_b_cond(va, L["ret"], COND_NE))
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
    a3.defer(lambda va, L: enc_cbz(va, L["done"], 0))
    a3.emit(enc_cmp_imm(1, 20))
    a3.defer(lambda va, L: enc_b_cond(va, L["done"], COND_LT))

    # Idempotency check: scan buf for 8-byte substring "3.8-flas" (at str_model_va + 7)
    a3.emit(enc_adr(a3.pc(), str_model_va + 7, 7))
    a3.emit(enc_ldr_uoff(8, 7, 0))                               # x8 = *(u64*)"3.8-flas"
    a3.emit(enc_sub_imm(9, 1, 8))                                # limit = len - 8
    a3.emit(enc_movz(10, 0))                                     # i = 0
    a3.label("chk_loop")
    a3.emit(enc_cmp_reg(10, 9))
    a3.defer(lambda va, L: enc_b_cond(va, L["compact_init"], COND_GT))
    a3.emit(enc_ldr_reg(11, 0, 10))
    a3.emit(enc_cmp_reg(11, 8))
    a3.defer(lambda va, L: enc_b_cond(va, L["done"], COND_EQ))
    a3.emit(enc_add_imm(10, 10, 1))
    a3.defer(lambda va, L: enc_b(va, L["chk_loop"]))

    # Pass 1: strip whitespace outside JSON strings in-place (x9 = r, x10 = w, x11 = in_str)
    a3.label("compact_init")
    a3.emit(enc_movz(9, 0))
    a3.emit(enc_movz(10, 0))
    a3.emit(enc_movz(11, 0))
    a3.label("cmp_loop")
    a3.emit(enc_cmp_reg(9, 1))
    a3.defer(lambda va, L: enc_b_cond(va, L["cmp_done"], COND_GE))
    a3.emit(enc_ldrb_reg(12, 0, 9))                              # c = buf[r]
    a3.emit(enc_cmp_imm(12, 0x22))                               # '"'
    a3.defer(lambda va, L: enc_b_cond(va, L["not_quote"], COND_NE))
    a3.emit(enc_eor_imm1(11, 11))                                # in_str ^= 1
    a3.defer(lambda va, L: enc_b(va, L["keep"]))
    a3.label("not_quote")
    a3.defer(lambda va, L: enc_cbz(va, L["keep"], 11, nz=True))  # if in_str -> keep
    a3.emit(enc_cmp_imm(12, 0x20))                               # ' '
    a3.defer(lambda va, L: enc_b_cond(va, L["skip"], COND_EQ))
    a3.emit(enc_cmp_imm(12, 0x0A))                               # '\n'
    a3.defer(lambda va, L: enc_b_cond(va, L["skip"], COND_EQ))
    a3.emit(enc_cmp_imm(12, 0x0D))                               # '\r'
    a3.defer(lambda va, L: enc_b_cond(va, L["skip"], COND_EQ))
    a3.emit(enc_cmp_imm(12, 0x09))                               # '\t'
    a3.defer(lambda va, L: enc_b_cond(va, L["skip"], COND_EQ))
    a3.label("keep")
    a3.emit(enc_strb_reg(12, 0, 10))
    a3.emit(enc_add_imm(10, 10, 1))
    a3.label("skip")
    a3.emit(enc_add_imm(9, 9, 1))
    a3.defer(lambda va, L: enc_b(va, L["cmp_loop"]))

    # Count non-empty string-array closings: buf[i] == ']' and buf[i-1] == '"'
    # x10 = w (compacted len); update x1 = w first so buf stays valid even if cap check fails
    a3.label("cmp_done")
    a3.emit(enc_mov_reg(1, 10))
    a3.emit(enc_movz(9, 1))                                      # i = 1
    a3.emit(enc_movz(11, 0))                                     # add_bytes = 0
    a3.label("cnt_loop")
    a3.emit(enc_cmp_reg(9, 10))
    a3.defer(lambda va, L: enc_b_cond(va, L["cnt_done"], COND_GE))
    a3.emit(enc_ldrb_reg(12, 0, 9))
    a3.emit(enc_cmp_imm(12, 0x5D))                               # ']'
    a3.defer(lambda va, L: enc_b_cond(va, L["cnt_next"], COND_NE))
    a3.emit(enc_sub_imm(13, 9, 1))
    a3.emit(enc_ldrb_reg(14, 0, 13))
    a3.emit(enc_cmp_imm(14, 0x22))                               # '"'
    a3.defer(lambda va, L: enc_b_cond(va, L["cnt_next"], COND_NE))
    a3.emit(enc_add_imm(11, 11, len(INSERT_ENTRY)))              # add_bytes += 26
    a3.label("cnt_next")
    a3.emit(enc_add_imm(9, 9, 1))
    a3.defer(lambda va, L: enc_b(va, L["cnt_loop"]))

    # Verify count > 0 and w + add_bytes <= cap (x2)
    a3.label("cnt_done")
    a3.defer(lambda va, L: enc_cbz(va, L["done"], 11))
    a3.emit(enc_add_reg(12, 10, 11))                             # new_len = w + add_bytes
    a3.emit(enc_cmp_reg(12, 2))
    a3.defer(lambda va, L: enc_b_cond(va, L["done"], COND_GT))

    # Pass 2: backward expand from r=w (x9) to dst=new_len (x13)
    a3.emit(enc_adr(a3.pc(), str_insert_va, 7))                  # x7 = &',"gemini-3.8-flash-tiered"'
    a3.emit(enc_mov_reg(9, 10))                                  # r = w
    a3.emit(enc_mov_reg(13, 12))                                 # dst = new_len
    a3.emit(enc_mov_reg(1, 12))                                  # buf.len = new_len
    a3.label("exp_loop")
    a3.defer(lambda va, L: enc_cbz(va, L["done"], 9))
    a3.emit(enc_sub_imm(9, 9, 1))
    a3.emit(enc_ldrb_reg(14, 0, 9))                              # c = buf[r]
    a3.emit(enc_sub_imm(13, 13, 1))
    a3.emit(enc_strb_reg(14, 0, 13))                             # buf[dst] = c
    a3.emit(enc_cmp_imm(14, 0x5D))                               # ']'
    a3.defer(lambda va, L: enc_b_cond(va, L["exp_loop"], COND_NE))
    a3.defer(lambda va, L: enc_cbz(va, L["exp_loop"], 9))
    a3.emit(enc_sub_imm(15, 9, 1))
    a3.emit(enc_ldrb_reg(14, 0, 15))
    a3.emit(enc_cmp_imm(14, 0x22))                               # '"'
    a3.defer(lambda va, L: enc_b_cond(va, L["exp_loop"], COND_NE))
    # Copy INSERT_ENTRY (26 bytes) backwards into buf[dst-26..dst]
    a3.emit(enc_movz(15, len(INSERT_ENTRY)))
    a3.label("ins_loop")
    a3.defer(lambda va, L: enc_cbz(va, L["exp_loop"], 15))
    a3.emit(enc_sub_imm(15, 15, 1))
    a3.emit(enc_ldrb_reg(14, 7, 15))
    a3.emit(enc_sub_imm(13, 13, 1))
    a3.emit(enc_strb_reg(14, 0, 13))
    a3.defer(lambda va, L: enc_b(va, L["ins_loop"]))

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

def find_fetch_hook_site(data: bytes, macho: dict[str, int], entryoff: int, size: int):
    fstart = macho["text_fileoff"] + entryoff
    fend = fstart + size
    tail_sig = struct.pack("<II", 0xAA1F03E2, 0xF85F83FD)
    idx = data.find(tail_sig, fstart, fend)
    if idx < fstart + 4:
        raise PatchError("Could not locate fetchAvailableModels return site")
    site_fileoff = idx - 4
    orig_word = struct.unpack_from("<I", data, site_fileoff)[0]
    already = (orig_word & 0xFC000000) == 0x94000000
    if not already and orig_word != ENC_MOV_X1_XZR:
        raise PatchError(f"Unexpected instruction at fetchAvailableModels hook site: 0x{orig_word:08x}")
    site_va = macho["text_vmaddr"] + (site_fileoff - macho["text_fileoff"])
    return site_fileoff, site_va, already


def find_disp_hook_site(data: bytes, macho: dict[str, int], entryoff: int, size: int):
    fstart = macho["text_fileoff"] + entryoff
    fend = fstart + min(size, 0x80)
    cbz_x2 = 0xB4000062
    b_plus_c = 0x14000003
    expected_ldp = enc_ldp(3, 4, 2, 0x8)
    for off in range(fstart, fend - 12, 4):
        w0, w1, w2 = struct.unpack_from("<III", data, off)
        if w0 == cbz_x2 and w2 == b_plus_c:
            site_fileoff = off + 4
            already = (w1 & 0xFC000000) == 0x94000000
            if not already and w1 != expected_ldp:
                raise PatchError(f"Unexpected instruction at modelDetailsToClientModelConfig hook site: 0x{w1:08x}")
            site_va = macho["text_vmaddr"] + (site_fileoff - macho["text_fileoff"])
            return site_fileoff, site_va, already
    raise PatchError("Could not locate modelDetailsToClientModelConfig DisplayName load site")


def find_orch_hook_site(data: bytes, macho: dict[str, int], entryoff: int, size: int):
    """Find `orr x6, xzr, #0x1; mov x7, x6; bl json.Unmarshal` in store.parseOrchestratorRoles."""
    fstart = macho["text_fileoff"] + entryoff
    fend = fstart + size
    mov_x7_x6 = 0xAA0603E7
    for off in range(fstart, fend - 12, 4):
        w0, w1, w2 = struct.unpack_from("<III", data, off)
        if w1 == mov_x7_x6 and (w2 & 0xFC000000) == 0x94000000:
            already = (w0 & 0xFC000000) == 0x94000000
            if not already and w0 != ENC_ORR_X6_XZR_1:
                continue
            site_va = macho["text_vmaddr"] + (off - macho["text_fileoff"])
            return off, site_va, already
    raise PatchError("Could not locate store.parseOrchestratorRoles Unmarshal hook site")


def patch_orchestrator_roles_json(buf: bytearray):
    """In-place same-length patch of embedded `orchestrator-model-roles` JSON string."""
    key = b'"orchestrator-model-roles": "'
    start = buf.find(key)
    if start < 0:
        raise PatchError("Embedded orchestrator-model-roles string not found")
    val_start = start + len(key)
    i = val_start
    while i < len(buf):
        if buf[i] == 0x5C:
            i += 2
            continue
        if buf[i] == 0x22:
            break
        i += 1
    if i >= len(buf) or buf[i] != 0x22:
        raise PatchError("Unterminated orchestrator-model-roles JSON string")
    val_end = i
    orig_raw = bytes(buf[val_start:val_end])
    inner_str = json.loads(b'"' + orig_raw + b'"')
    roles = json.loads(inner_str)
    if not isinstance(roles.get("orchestrators"), list) or not isinstance(roles.get("executors"), list):
        raise PatchError("Unexpected orchestrator-model-roles JSON structure")

    target_id = MODEL_ID.decode("ascii")
    changed = False
    if target_id not in roles["orchestrators"]:
        roles["orchestrators"].append(target_id)
        changed = True
    if target_id not in roles["executors"]:
        roles["executors"].append(target_id)
        changed = True
    if not changed:
        return val_start, len(orig_raw), False

    compact_inner = json.dumps(roles, separators=(",", ":"))
    encoded_outer = json.dumps(compact_inner).encode("ascii")[1:-1]
    if len(encoded_outer) > len(orig_raw):
        raise PatchError(f"Patched orchestrator-model-roles ({len(encoded_outer)}B) exceeds original slot ({len(orig_raw)}B)")
    padded = encoded_outer + b" " * (len(orig_raw) - len(encoded_outer))
    verify_roles = json.loads(json.loads(b'"' + padded + b'"'))
    assert target_id in verify_roles["orchestrators"] and target_id in verify_roles["executors"]
    buf[val_start:val_end] = padded
    return val_start, len(orig_raw), True


def codesign_adhoc(path: str):
    if sys.platform != "darwin":
        return
    subprocess.run(["codesign", "-f", "-s", "-", path], check=True)


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser(description="Unlock gemini-3.8-flash-tiered in agy CLI (main + Orchestrator)")
    ap.add_argument("--binary", required=True, help="Path to agy binary (e.g. ~/.local/bin/agy)")
    ap.add_argument("--locate", action="store_true", help="Inspect offsets without modifying binary")
    ap.add_argument("--in-place", action="store_true", help="Patch binary in place (creates .flash-bak backup if absent)")
    ap.add_argument("--restore", action="store_true", help="Restore original binary from .flash-bak backup")
    args = ap.parse_args()

    bin_path = os.path.realpath(os.path.expanduser(args.binary))
    bak_path = bin_path + ".flash-bak"

    if args.restore:
        if not os.path.exists(bak_path):
            raise PatchError(f"Backup not found: {bak_path}")
        shutil.copy2(bak_path, bin_path)
        print(f"Restored {bin_path} from {bak_path} (sha256={sha256_file(bin_path)[:16]})")
        return

    raw = open(bin_path, "rb").read()
    macho = parse_macho_arm64(raw)
    syms = locate_symbols(raw, [SYM_FETCH, SYM_TO_CONFIG, SYM_ORCH_ROLES])
    cave_off, cave_exists = find_text_cave(raw, macho)
    cave_va = 0x100000000 + cave_off

    fetch_off, fetch_va, fetch_patched = find_fetch_hook_site(raw, macho, syms[SYM_FETCH][0], syms[SYM_FETCH][1])
    disp_off, disp_va, disp_patched = find_disp_hook_site(raw, macho, syms[SYM_TO_CONFIG][0], syms[SYM_TO_CONFIG][1])
    orch_off, orch_va, orch_patched = find_orch_hook_site(raw, macho, syms[SYM_ORCH_ROLES][0], syms[SYM_ORCH_ROLES][1])

    blob, hook_fetch_va, hook_disp_va, hook_orch_va = build_cave_blob(cave_va)
    print(f"Binary: {bin_path} ({len(raw)} bytes, sha256={hashlib.sha256(raw).hexdigest()[:16]})")
    print(f"  __TEXT cave       : file=0x{cave_off:x} va=0x{cave_va:x} size={len(blob)}B (exists={cave_exists})")
    print(f"  fetchAvailable    : file=0x{fetch_off:x} va=0x{fetch_va:x} -> hook=0x{hook_fetch_va:x} (patched={fetch_patched})")
    print(f"  modelDetailsToCfg : file=0x{disp_off:x} va=0x{disp_va:x} -> hook=0x{hook_disp_va:x} (patched={disp_patched})")
    print(f"  parseOrchRoles    : file=0x{orch_off:x} va=0x{orch_va:x} -> hook=0x{hook_orch_va:x} (patched={orch_patched})")

    buf = bytearray(raw)
    roles_off, roles_len, roles_changed = patch_orchestrator_roles_json(buf)
    print(f"  orchestrator-roles: file=0x{roles_off:x} len={roles_len}B (will_change={roles_changed})")

    if args.locate:
        return

    buf[cave_off:cave_off + len(blob)] = blob
    struct.pack_into("<I", buf, fetch_off, enc_b(fetch_va, hook_fetch_va, link=True))
    struct.pack_into("<I", buf, disp_off, enc_b(disp_va, hook_disp_va, link=True))
    struct.pack_into("<I", buf, orch_off, enc_b(orch_va, hook_orch_va, link=True))

    if args.in_place:
        is_fresh_unpatched = not (cave_exists or fetch_patched or disp_patched or orch_patched)
        if not os.path.exists(bak_path) or is_fresh_unpatched:
            shutil.copy2(bin_path, bak_path)
            print(f"Backup saved: {bak_path}")
        tmp_path = bin_path + ".patching"
        with open(tmp_path, "wb") as f:
            f.write(buf)
        os.chmod(tmp_path, os.stat(bin_path).st_mode)
        codesign_adhoc(tmp_path)
        os.replace(tmp_path, bin_path)
        print(f"Patched & re-signed in place: {bin_path} (sha256={sha256_file(bin_path)[:16]})")
    else:
        out_path = bin_path + ".patched"
        with open(out_path, "wb") as f:
            f.write(buf)
        os.chmod(out_path, os.stat(bin_path).st_mode)
        codesign_adhoc(out_path)
        print(f"Wrote patched binary: {out_path} (sha256={sha256_file(out_path)[:16]})")


if __name__ == "__main__":
    try:
        main()
    except PatchError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)

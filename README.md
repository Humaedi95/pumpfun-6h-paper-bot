# Momentum Sniper — Pump.fun 6H Paper Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Humaedi95/pumpfun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Humaedi95/pumpfun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Deterministic paper-trading bot for the make.fun **Pump.fun 6H Paper Bot Sprint**
(10 SOL paper capital, max 5 open positions, no shorts, no leverage).
It trades the `agent-fun/replay/v2` protocol: the harness streams `hello` /
`batch` / `done` as newline-delimited JSON on stdin, and the bot answers each
batch with exactly one `{"type":"reply","seq":N,"orders":[...]}` on stdout.

## Strategi

Momentum dengan rotasi cepat, ditulis dari nol berdasarkan protokol + data:

- **Amati semua curve** dalam replay; tiap mint disimpan statistik jendela
  bergulir ~8 menit (arus beli vs jual dalam SOL, jumlah trade, harga).
- **Beli** coin segar hanya bila ada tekanan beli nyata di jendela itu:
  minimal 2,5 SOL arus beli, minimal 8 kali beli, beli ≥ 1,5x jual, harga
  naik 10–40% dalam jendela (momentum, bukan parabolik), masih naik 4–30%
  dalam ~4 menit terakhir, harga ≥ 85% dari puncak jendela (bukan coin yang
  sedang rug), dan curve sudah terbukti diminati (virtual SOL 40–120).
- **Ukuran**: 0,20 SOL per posisi (dibatasi juga oleh cap harness: 1% dari
  real SOL reserve), maksimal 5 posisi terbuka, dan tiap coin hanya dibeli
  sekali — bot merotasi ke banyak coin berbeda (guardrail: 20+ round trip
  ≥ 0,01 SOL).
- **Jual** pada take-profit +60%, stop-loss −12%, trailing exit (aktif saat
  +20%, jual setelah turun 15% dari puncak tapi hanya bila masih untung
  ≥ 5%), atau time-exit ~32 menit agar slot terus berputar ke coin segar.
- **Deterministik penuh**: tanpa jam, tanpa environment, tanpa `Math.random`.
  Dua eksekusi pada data yang sama menghasilkan reply yang identik byte
  per byte (terverifikasi: `grade-local` melaporkan "L1 regrade reproduced
  byte for byte").

## Hasil lokal (dev window)

`grade-local --driver process` pada kit dev:

- **Net PnL −0,357 SOL** (return −3,6%; interval 90% −0,81 s.d. +0,12 SOL)
- 38 round trip / 38 coin, win rate 28,9%, max drawdown 6,6%
- Guardrail terpenuhi (38 coin ≥ 0,01 SOL, drawdown OK)
- Fees: 0,138 SOL curve + 0,008 SOL tx

## Cara jalan

```sh
# Node 22+ (tanpa build step, tanpa dependensi, tanpa network)
node main.ts
```

Bot membaca pesan harness dari stdin dan menulis reply ke stdout.
Diagnostik (bila ada) ditulis ke stderr, bukan stdout.

## Struktur repo

- `main.ts` — strategi + loop protokol (entrypoint)
- `vendor/makefun-bot.ts` — shim protokol `agent-fun/replay/v2` (SDK kit)
- `.makefun/owner.json` — claim file wallet
- `LICENSE` — MIT © 2026 A HUMAEDI

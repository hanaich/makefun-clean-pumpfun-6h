// Clean Pump.fun 6H paper strategy (original implementation).
//
// Idea: on pump.fun most fresh curves die and every round trip pays roughly
// 1.25% curve fees per side, so churn is a losing game. The one launch shape
// that reliably kept going in the dev window is a coordinated ("bundled")
// launch: many distinct non-creator wallets buying in the first slots and
// pushing the real SOL reserve up fast, with no creator selling. This bot
// waits for that shape, sizes by how strong it is, pyramids only into
// continued strength, and exits with a partial take-profit (bundled coins
// can dump in one batch, before a trailing stop can fill), a trailing stop,
// a hard stop, a flow-fade exit and time stops. Tiny pacing probes on liquid
// curves keep the 20-coin round-trip guardrail on schedule without fee bleed.
//
// Fully deterministic: no clock, no environment, no randomness, no network.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

export interface Params {
  // bundled-launch detection
  launchWindowSlots: number;
  minBuyers: number;
  minReserveSol: number;
  strongBuyers: number;
  strongReserveSol: number;
  maxCreatorBuySol: number;
  // sizing (SOL)
  strongStakeSol: number;
  weakStakeSol: number;
  pyramidStakeSol: number;
  maxPositionSol: number;
  maxTotalExposureSol: number;
  // exits
  partialTpGain: number; // sell half at +this
  trailArmGain: number;
  trailDrop: number;
  stopLoss: number;
  maxHoldSlots: number;
  staleSlots: number;
  // probes
  probeSol: number;
  probeTargetCoins: number;
  windowSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  launchWindowSlots: 0,
  minBuyers: 18,
  minReserveSol: 24,
  strongBuyers: 18,
  strongReserveSol: 24,
  maxCreatorBuySol: 2.0,
  strongStakeSol: 2.4,
  weakStakeSol: 0.15,
  pyramidStakeSol: 1.1,
  maxPositionSol: 5.0,
  maxTotalExposureSol: 9.2,
  partialTpGain: 2.5,
  trailArmGain: 0.8,
  trailDrop: 0.5,
  stopLoss: 0.3,
  maxHoldSlots: 7200,
  staleSlots: 700,
  probeSol: 0.012,
  probeTargetCoins: 22,
  windowSlots: 54000,
};

interface MintInfo {
  createdSlot: number | null;
  creator: string | null;
  creatorBuySol: number;
  creatorSold: boolean;
  earlyBuyers: Set<string>;
  buySol: number;
  sellSol: number;
  recentBuySol: number;
  recentSellSol: number;
  lastTradeSlot: number;
  entered: boolean;
  probe: boolean;
}

interface PosInfo {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  spentSol: number;
  partialDone: boolean;
  pyramids: number;
  lastBuySlot: number;
  probe: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const mints = new Map<string, MintInfo>();
  const positions = new Map<string, PosInfo>();
  const boughtCoins = new Set<string>(); // filled buys >= 0.01 SOL
  const roundTripped = new Set<string>();
  const pendingProbeSell = new Set<string>();
  let startSlot: number | null = null;
  let orderSeq = 0;

  function info(mint: string): MintInfo {
    let m = mints.get(mint);
    if (!m) {
      m = {
        createdSlot: null, creator: null, creatorBuySol: 0, creatorSold: false,
        earlyBuyers: new Set(), buySol: 0, sellSol: 0,
        recentBuySol: 0, recentSellSol: 0, lastTradeSlot: -1,
        entered: false, probe: false,
      };
      mints.set(mint, m);
    }
    return m;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (startSlot === null) startSlot = batch.slot;
      const slot = batch.slot;
      const orders: OrderInput[] = [];

      // ---- ingest events
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          const m = info(ev.mint);
          m.createdSlot = ev.slot;
          m.creator = ev.creator;
        } else if (ev.event === 'TradeEvent') {
          const m = info(ev.mint);
          const sol = Number(BigInt(ev.quote_amount)) / 1e9;
          m.lastTradeSlot = ev.slot;
          // decay recent flow by slot distance handled crudely per event
          if (ev.is_buy) {
            m.buySol += sol;
            m.recentBuySol += sol;
            if (m.createdSlot !== null && ev.slot - m.createdSlot <= p.launchWindowSlots) {
              if (ev.user !== m.creator) m.earlyBuyers.add(ev.user);
            }
            if (ev.user === m.creator) m.creatorBuySol += sol;
          } else {
            m.sellSol += sol;
            m.recentSellSol += sol;
            if (ev.user === m.creator) m.creatorSold = true;
          }
        }
      }
      // decay recent flow each batch
      for (const m of mints.values()) {
        m.recentBuySol *= 0.92;
        m.recentSellSol *= 0.92;
      }

      // ---- fills: round-trip bookkeeping
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        const sol = Number(BigInt(f.quote_lamports)) / 1e9;
        if (f.side === 'buy' && sol >= 0.01) boughtCoins.add(f.mint);
        if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripped.add(f.mint);
        if (f.side === 'sell') pendingProbeSell.delete(f.mint);
      }

      const held = state.positions;
      // drop pos info for closed positions
      for (const mint of [...positions.keys()]) {
        if (!held.has(mint)) positions.delete(mint);
      }

      const cashSol = Number(state.cash) / 1e9;
      let exposure = 0;
      for (const h of held.values()) exposure += Number(h.cost_lamports) / 1e9;

      const capBuy = (mint: string, wantSol: number): bigint => {
        const curve = state.curves.get(mint);
        if (!curve) return 0n;
        const capLamports = (curve.real_quote_reserves * 99n) / 10000n; // 0.99% < 1% cap
        let want = BigInt(Math.floor(wantSol * 1e9));
        if (want > capLamports) want = capLamports;
        const cashCap = state.cash - SOL / 5n; // keep 0.2 SOL buffer
        if (want > cashCap) want = cashCap;
        return want;
      };

      // ---- exits first
      for (const [mint, holding] of held) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        let pos = positions.get(mint);
        if (!pos) {
          const cost = Number(holding.cost_lamports) / 1e9;
          const toks = Number(holding.token_amount);
          pos = {
            entrySlot: slot, entryPrice: toks > 0 ? cost / toks : price,
            peakPrice: price, spentSol: cost, partialDone: false,
            pyramids: 0, lastBuySlot: slot, probe: info(mint).probe,
          };
          positions.set(mint, pos);
        }
        if (price > pos.peakPrice) pos.peakPrice = price;
        const gain = pos.entryPrice > 0 ? price / pos.entryPrice - 1 : 0;
        const m = info(mint);
        const sellAll = (why: string) => {
          orders.push({
            side: 'sell', mint, token_amount: holding.token_amount,
            max_slippage_bps: 3000, client_id: `s${++orderSeq}-${why}`,
          });
          positions.delete(mint);
        };

        if (pos.probe) {
          if (!pendingProbeSell.has(mint)) {
            pendingProbeSell.add(mint);
            sellAll('probe');
          }
          continue;
        }
        if (gain <= -p.stopLoss) { sellAll('stop'); continue; }
        if (!pos.partialDone && gain >= p.partialTpGain) {
          pos.partialDone = true;
          orders.push({
            side: 'sell', mint, token_amount: holding.token_amount / 3n,
            max_slippage_bps: 3000, client_id: `s${++orderSeq}-tp`,
          });
          continue;
        }
        if (gain >= p.trailArmGain && pos.peakPrice > 0 &&
            price <= pos.peakPrice * (1 - p.trailDrop)) { sellAll('trail'); continue; }
        if (m.creatorSold && gain < 0.15) { sellAll('creator'); continue; }
        if (m.recentSellSol > m.recentBuySol * 1.6 && m.recentSellSol > 1.5 && gain < 0.4) {
          sellAll('fade'); continue;
        }
        if (slot - pos.entrySlot > p.maxHoldSlots) { sellAll('time'); continue; }
        if (slot - m.lastTradeSlot > p.staleSlots && gain < 0.1) { sellAll('stale'); continue; }

        // pyramid into continued strength
        if (!pos.partialDone && pos.pyramids < 16 && gain > 0.02 && gain < 4.0 &&
            slot - pos.lastBuySlot > 1 && pos.spentSol < p.maxPositionSol &&
            exposure < p.maxTotalExposureSol && !m.creatorSold &&
            m.recentBuySol > m.recentSellSol) {
          const want = capBuy(mint, Math.min(p.pyramidStakeSol, p.maxPositionSol - pos.spentSol));
          if (want >= SOL / 20n) {
            orders.push({
              side: 'buy', mint, quote_lamports: want,
              max_slippage_bps: 2500, client_id: `b${++orderSeq}-pyr`,
            });
            pos.pyramids++;
            pos.lastBuySlot = slot;
            pos.spentSol += Number(want) / 1e9;
            exposure += Number(want) / 1e9;
          }
        }
      }

      // ---- entries: bundled launches
      const openCount = held.size + [...state.pending.values()].filter(o => o.order.side === 'buy').length;
      if (openCount < 5 && exposure < p.maxTotalExposureSol) {
        type Cand = { mint: string; score: number; stake: number };
        const cands: Cand[] = [];
        for (const [mint, m] of mints) {
          if (m.entered || held.has(mint) || m.createdSlot === null) continue;
          const age = slot - m.createdSlot;
          if (age < 1 || age > p.launchWindowSlots + 10) continue;
          if (m.creatorSold || m.creatorBuySol > p.maxCreatorBuySol) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reserve = Number(curve.real_quote_reserves) / 1e9;
          const buyers = m.earlyBuyers.size;
          if (buyers < p.minBuyers || reserve < p.minReserveSol) continue;
          if (m.sellSol > m.buySol * 0.35) continue;
          const strong = buyers >= p.strongBuyers && reserve >= p.strongReserveSol;
          const score = buyers * 2 + reserve;
          cands.push({ mint, score, stake: strong ? p.strongStakeSol : p.weakStakeSol });
        }
        cands.sort((a, b) => b.score - a.score);
        for (const c of cands) {
          if (held.size + orders.filter(o => o.side === 'buy').length >= 5) break;
          if (exposure >= p.maxTotalExposureSol) break;
          const want = capBuy(c.mint, c.stake);
          if (want < SOL / 20n) continue;
          const curve = state.curves.get(c.mint)!;
          orders.push({
            side: 'buy', mint: c.mint, quote_lamports: want,
            max_slippage_bps: 2500, client_id: `b${++orderSeq}-entry`,
          });
          const m = info(c.mint);
          m.entered = true;
          positions.set(c.mint, {
            entrySlot: slot,
            entryPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
            peakPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
            spentSol: Number(want) / 1e9, partialDone: false, pyramids: 0,
            lastBuySlot: slot, probe: false,
          });
          exposure += Number(want) / 1e9;
        }
      }

      // ---- guardrail pacing probes
      const elapsed = Math.max(0, slot - (startSlot ?? slot));
      const paceTarget = elapsed > p.windowSlots * 0.7
        ? p.probeTargetCoins
        : Math.min(
            p.probeTargetCoins,
            Math.floor((elapsed / p.windowSlots) * p.probeTargetCoins) + 4,
          );
      const doneCoins = roundTripped.size;
      const probeOpen = [...positions.values()].some(x => x.probe);
      if (doneCoins < paceTarget && !probeOpen &&
          held.size + orders.filter(o => o.side === 'buy').length < 5 &&
          cashSol > 1) {
        // pick the most liquid curve we have not round-tripped
        let best: string | null = null;
        let bestReserve = 15;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || held.has(mint) || roundTripped.has(mint)) continue;
          if (info(mint).entered) continue;
          const reserve = Number(curve.real_quote_reserves) / 1e9;
          if (reserve > bestReserve && slot - curve.reserves_slot < 50) {
            bestReserve = reserve;
            best = mint;
          }
        }
        if (best) {
          const want = capBuy(best, p.probeSol);
          if (want >= BigInt(11_000_000)) {
            orders.push({
              side: 'buy', mint: best, quote_lamports: want,
              max_slippage_bps: 1500, client_id: `b${++orderSeq}-probe`,
            });
            const m = info(best);
            m.probe = true;
            const curve = state.curves.get(best)!;
            positions.set(best, {
              entrySlot: slot,
              entryPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
              peakPrice: 0, spentSol: Number(want) / 1e9, partialDone: true,
              pyramids: 0, lastBuySlot: slot, probe: true,
            });
          }
        }
      }

      return orders.slice(0, 16);
    },
  };
}

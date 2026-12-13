// Entrypoint: wires the vendored agent-fun/replay/v2 shim to the dip-harvest strategy.
// The shim owns the wire (hello, then one reply of orders per batch, decided on that slot and
// filled latency_slots later); this file only translates its state into the strategy's view and
// the strategy's orders back into shim order inputs. Amounts cross as bigint lamports.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';
import { DipHarvest, type BatchView, type EventView, type FillView, type HelloView } from './strategy.ts';

const strategy = new DipHarvest();
let hello: HelloView | null = null;

function helloView(state: BotState): HelloView {
  const h = state.hello;
  return {
    capital: BigInt(h.capital.lamports),
    caps: {
      maxOpen: h.caps.max_open_positions,
      maxOrderBps: h.caps.max_order_bps_of_real_reserve,
      maxOrders: h.caps.max_orders_per_batch,
    },
    latency: h.latency_slots,
    txFee: state.txFeeLamports(),
    failedBps: h.fees.failed_tx_bps,
    fbFallback: BigInt(h.fees.protocol_bps_fallback),
    cbFallback: BigInt(h.fees.creator_bps_fallback),
  };
}

function batchView(state: BotState, batch: Batch): BatchView {
  const events: EventView[] = batch.events.map((e) => {
    if (e.event === 'TradeEvent') {
      return {
        event: e.event, slot: e.slot, mint: e.mint, is_buy: e.is_buy, user: e.user,
        quote_amount: e.quote_amount,
        virtual_quote_reserves: e.virtual_quote_reserves,
        virtual_token_reserves: e.virtual_token_reserves,
        real_quote_reserves: e.real_quote_reserves,
        real_token_reserves: e.real_token_reserves,
        fee_basis_points: e.fee_basis_points,
        creator_fee_basis_points: e.creator_fee_basis_points,
      };
    }
    if (e.event === 'CreateEvent') {
      return {
        event: e.event, slot: e.slot, mint: e.mint,
        virtual_quote_reserves: e.virtual_quote_reserves,
        virtual_token_reserves: e.virtual_token_reserves,
        real_token_reserves: e.real_token_reserves,
      };
    }
    return {
      event: e.event, slot: e.slot, mint: e.mint,
      virtual_quote_reserves: '0', virtual_token_reserves: '0', real_token_reserves: '0',
    };
  });
  const fills: FillView[] = batch.fills.map((f) => ({
    client_id: f.client_id, mint: f.mint, side: f.side, status: f.status, reason: f.reason,
    decided_slot: f.decided_slot, slot: f.slot,
    quote_lamports: BigInt(f.quote_lamports), token_amount: BigInt(f.token_amount),
    fee_lamports: BigInt(f.fee_lamports), tx_fee_lamports: BigInt(f.tx_fee_lamports),
  }));
  return {
    seq: batch.seq,
    slot: batch.slot,
    events,
    fills,
    account: {
      cash_lamports: state.cash,
      positions: [...state.positions.entries()].map(([mint, p]) => ({
        mint, token_amount: p.token_amount, cost_lamports: p.cost_lamports,
      })),
    },
    hello: hello as HelloView,
  };
}

await runBot({
  onHello(state) {
    hello = helloView(state);
  },
  onBatch(state, batch): OrderInput[] {
    if (hello === null) hello = helloView(state);
    return strategy.onBatch(batchView(state, batch)).map((o) =>
      o.side === 'buy'
        ? { side: 'buy' as const, mint: o.mint, quote_lamports: o.quote_lamports, max_slippage_bps: o.max_slippage_bps, client_id: o.client_id }
        : { side: 'sell' as const, mint: o.mint, token_amount: o.token_amount, max_slippage_bps: o.max_slippage_bps, client_id: o.client_id },
    );
  },
});

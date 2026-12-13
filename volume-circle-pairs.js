// Daily volume sniper for the CIRCLE wallet's EURC/USDC and cirBTC/USDC
// SimpleAMM pools on Arc Testnet (deco approved 2026-12-13: 1000 txns/day
// = 500 rounds/day = 250 rounds per pool, buy 0.1 USDC then sell back
// exactly the token received). Different from the burner daily sniper.
//
// Circle wallet is a smart-contract account: every write goes through
// `circle wallet execute` (bundler userOp), ~2 CLI calls per round.
// Estimated runtime 2.2-3h for 500 rounds; fees ~0.3 USDC/day equivalent
// (CLI-reported networkFee is NOT deducted from the wallet balance on Arc
// testnet — verified 2026-11-16; logged for the record only).
//
// Pools (deployed via Circle CLI 2026-12-13, see
// ~/workspace/tokens/circle-pairs-2026-12-13.md):
//   EURC/USDC   0xafba62cf82da3e381fab5a641cd9050245230cee (seeded by Circle 50/50)
//   cirBTC/USDC 0x7c72dc027f9e5aca7147a9aa7d0a9e2e386bab8a (seeded by burner 0.0001/10)
//
// Safety (same discipline as volume-circle.js — read its header):
// - Arc testnet only (chainId guard 5042002). Never mainnet.
// - Gas pre-check + re-check every 10 rounds: abort/stop if > 100 gwei.
// - Budget guard: abort/stop if Circle USDC view balance < 55 (floor 50).
// - A failed buy/sell is NEVER blindly retried: CLI failure != tx failure.
//   After any failed write, re-read balances on-chain first. Buy landed
//   anyway -> sell back at once. Sell landed anyway -> recover tx hash
//   from pool Swap events, skip retry. Sell genuinely missing -> ONE
//   recovery sell with fresh quote; if that fails, STOP that pool.
// - Allowances are checked before rounds and topped up via CLI approve
//   only if insufficient (approve failure is reconciled via allowance()).
//
// Usage:
//   node volume-circle-pairs.js [--rounds <N per pool, default 250>] [--dry-run]
//   Daily command: node ~/workspace/sniper/volume-circle-pairs.js --rounds 250
//   --pool eurc|cirbtc: run only that pool (same-day top-up of missing rounds).
//   --dry-run: quotes + guards only, no writes.
// Logs: volume-logs/<YYYY-MM-DD Asia/Jakarta>-circle-pairs.jsonl + summary.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { ethers } = require('ethers');

const DIR = __dirname;
const RPC = 'https://rpc.testnet.arc.io';
const CHAIN_ID = 5042002;
const CIRCLE = '0xc7d81269debced5e62069a4d42950965853aa300';
const USDC_VIEW = '0x3600000000000000000000000000000000000000'; // 6 dec
const CLI = path.join(process.env.HOME, 'workspace/circle-agent-wallet/node_modules/.bin/circle');
const CLI_CWD = path.join(process.env.HOME, 'workspace/circle-agent-wallet');
const BUY_SIZE = 100000n; // 0.1 USDC (6 dec)
const SLIPPAGE_BPS = 9500n;
const MAX_GAS_GWEI = 100n;
const MIN_USDC = 55n * 10n ** 6n;
const EXPLORER = 'https://explorer.testnet.arc.io';

const POOLS = [
  {
    name: 'eurc', label: 'EURC/USDC',
    pool: '0xafba62cf82da3e381fab5a641cd9050245230cee',
    token: '0x89b50855aa3be2f677cd6303cec089b5f319d72a', symbol: 'EURC', decimals: 6,
    approveToken: 1000n * 10n ** 6n, // sell-back allowance top-up size
  },
  {
    name: 'cirbtc', label: 'cirBTC/USDC',
    pool: '0x7c72dc027f9e5aca7147a9aa7d0a9e2e386bab8a',
    token: '0xf0C4a4CE82A5746AbAAd9425360Ab04fbBA432BF', symbol: 'cirBTC', decimals: 8,
    approveToken: 1000000n, // 0.01 cirBTC allowance top-up size
  },
];
const APPROVE_USDC = 1000n * 10n ** 6n;

const AMM_ABI = [
  'function deco() view returns (address)',
  'function quote() view returns (address)',
  'function getAmountOut(uint256,uint256,uint256) view returns (uint256)',
  'function getReserves() view returns (uint256,uint256)',
  'event Swap(address indexed trader, bool isBuy, uint256 amountIn, uint256 amountOut)',
];
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

function parseArgs() {
  const args = process.argv.slice(2);
  const out = { rounds: 250, dryRun: false, pool: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--rounds') out.rounds = Number(args[++i]);
    else if (args[i] === '--dry-run') out.dryRun = true;
    else if (args[i] === '--pool') out.pool = args[++i];
    else throw new Error(`unknown arg ${args[i]}`);
  }
  if (!Number.isInteger(out.rounds) || out.rounds < 1 || out.rounds > 1000) {
    throw new Error('--rounds (per pool) must be an integer between 1 and 1000');
  }
  if (out.pool !== null && !POOLS.some((p) => p.name === out.pool)) {
    throw new Error('--pool must be eurc or cirbtc');
  }
  return out;
}

function jakartaDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
}

// One `circle wallet execute`; never throws for CLI-level failure.
function circleExecute(sig, params, contract) {
  const argv = ['wallet', 'execute', sig, ...params.map(String),
    '--contract', contract, '--address', CIRCLE, '--chain', 'ARC-TESTNET', '--output', 'json'];
  const started = Date.now();
  const res = spawnSync(CLI, argv, {
    cwd: CLI_CWD,
    env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 1024 * 1024,
  });
  const ms = Date.now() - started;
  const out = (res.stdout || '') + (res.stderr || '');
  const jsonStart = out.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(out.slice(jsonStart));
      const d = parsed.data || {};
      if (d.state === 'COMPLETE' && d.txHash) {
        return { ok: true, txHash: d.txHash, networkFee: d.networkFee || '0', ms };
      }
      return { ok: false, error: `state=${d.state || '?'} txHash=${d.txHash || 'none'}`, ms, raw: out.slice(0, 500) };
    } catch (e) { /* fall through */ }
  }
  return { ok: false, error: `CLI exit ${res.status} / unparsable output`, ms, raw: out.slice(0, 500) };
}

async function main() {
  const { rounds, dryRun, pool } = parseArgs();
  const pools = pool ? POOLS.filter((p) => p.name === pool) : POOLS;
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== CHAIN_ID) throw new Error(`Chain guard: RPC reports ${net.chainId}, expected ${CHAIN_ID}`);
  const usdc = new ethers.Contract(USDC_VIEW, ERC20_ABI, provider);

  const date = jakartaDate();
  const logPath = path.join(DIR, 'volume-logs', `${date}-circle-pairs.jsonl`);
  const summaryPath = path.join(DIR, 'volume-logs', `${date}-circle-pairs-summary.json`);
  const log = (obj) => { if (!dryRun) fs.appendFileSync(logPath, JSON.stringify(obj) + '\n'); };

  async function gasGuard() {
    const fee = await provider.getFeeData();
    const gp = fee.gasPrice ?? fee.maxFeePerGas;
    return gp;
  }
  const gp0 = await gasGuard();
  if (gp0 && gp0 > MAX_GAS_GWEI * 10n ** 9n) throw new Error(`Gas ${ethers.formatUnits(gp0, 'gwei')} gwei > ${MAX_GAS_GWEI} — aborting`);
  const startUsdcAll = await usdc.balanceOf(CIRCLE);
  if (startUsdcAll < MIN_USDC) throw new Error(`USDC ${ethers.formatUnits(startUsdcAll, 6)} < 55 — aborting (budget guard)`);
  console.log(`Circle pairs sniper | ${rounds} rounds/pool x ${pools.length} pools = ${rounds * pools.length} rounds, ${rounds * pools.length * 2} txs | USDC ${ethers.formatUnits(startUsdcAll, 6)} | gas ${ethers.formatUnits(gp0, 'gwei')} gwei${dryRun ? ' | DRY-RUN (no writes)' : ''}`);

  const summary = {
    date, chain: 'arc-circle-pairs', chainId: CHAIN_ID, wallet: CIRCLE,
    roundsPerPool: rounds, poolFilter: pool, dryRun, startedAt: new Date().toISOString(),
    startUsdc: startUsdcAll.toString(), pools: {},
  };
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { if (!stopping) { stopping = true; console.log(`\n${sig} — stopping after current round.`); } });
  }

  for (const P of pools) {
    if (stopping) break;
    const amm = new ethers.Contract(P.pool, AMM_ABI, provider);
    const token = new ethers.Contract(P.token, ERC20_ABI, provider);
    const [decoAddr, quoteAddr, sym, dec] = await Promise.all([amm.deco(), amm.quote(), token.symbol(), token.decimals()]);
    if (decoAddr.toLowerCase() !== P.token.toLowerCase() || quoteAddr.toLowerCase() !== USDC_VIEW.toLowerCase()) {
      throw new Error(`${P.label} pool token mismatch: deco=${decoAddr} quote=${quoteAddr}`);
    }
    if (sym !== P.symbol || Number(dec) !== P.decimals) throw new Error(`${P.label} token identity mismatch: ${sym}/${dec}`);

    const findSwapTx = async (fromBlock, isBuy) => {
      const events = await amm.queryFilter(amm.filters.Swap(CIRCLE), fromBlock, 'latest');
      const match = events.find((e) => e.args.isBuy === isBuy);
      return match ? match.transactionHash : null;
    };
    const sellAmount = async (amount) => {
      const [rT, rB] = await amm.getReserves();
      const q = await amm.getAmountOut(amount, rT, rB);
      return circleExecute('sell(uint256,uint256)', [amount.toString(), ((q * SLIPPAGE_BPS) / 10000n).toString()], P.pool);
    };

    const startToken = await token.balanceOf(CIRCLE);
    const startUsdc = await usdc.balanceOf(CIRCLE);
    const [rT0, rB0] = await amm.getReserves();
    console.log(`\n${P.label} pool ${P.pool} | reserves ${ethers.formatUnits(rT0, P.decimals)} ${P.symbol} / ${ethers.formatUnits(rB0, 6)} USDC | Circle ${P.symbol} ${ethers.formatUnits(startToken, P.decimals)}`);

    // Allowance top-ups (skipped in dry-run; reported instead).
    const needUsdc = BUY_SIZE * BigInt(rounds);
    const [allowUsdc, allowToken] = await Promise.all([
      usdc.allowance(CIRCLE, P.pool), token.allowance(CIRCLE, P.pool),
    ]);
    const quote1 = await amm.getAmountOut(BUY_SIZE, rB0, rT0);
    const needToken = quote1 * BigInt(rounds) * 2n; // generous sell-back cover
    for (const [label, contract, need, have, topUp] of [
      ['USDC', USDC_VIEW, needUsdc, allowUsdc, APPROVE_USDC],
      [P.symbol, P.token, needToken, allowToken, P.approveToken],
    ]) {
      if (have >= need) continue;
      if (dryRun) { console.log(`  dry-run: ${label} allowance ${have} < needed ${need} — would approve ${topUp}`); continue; }
      const ap = circleExecute('approve(address,uint256)', [P.pool, topUp.toString()], contract);
      const now = await new ethers.Contract(contract, ERC20_ABI, provider).allowance(CIRCLE, P.pool);
      if (now < need) throw new Error(`${P.label} ${label} approve failed (allowance ${now} < ${need}, CLI ok=${ap.ok}) — aborting pool`);
      console.log(`  approved ${label} ${topUp} -> ${P.pool} tx ${ap.txHash || '(recovered via allowance)'}`);
      log({ pool: P.name, type: 'approve', token: label, amount: topUp.toString(), tx: ap.txHash || null, url: ap.txHash ? `${EXPLORER}/tx/${ap.txHash}` : null, ts: new Date().toISOString() });
    }

    const stats = {
      pool: P.pool, token: P.token, symbol: P.symbol,
      roundsPlanned: rounds, roundsCompleted: 0, roundsFailed: 0, txs: 0,
      boughtUsdc: 0n, soldUsdc: 0n, boughtToken: 0n, soldToken: 0n,
      networkFees: 0n, firstTx: null, lastTx: null,
      startToken: startToken.toString(), startUsdc: startUsdc.toString(),
      reservesStart: { token: rT0.toString(), usdc: rB0.toString() },
    };

    if (dryRun) {
      const back = await amm.getAmountOut(quote1, rT0 - quote1, rB0 + BUY_SIZE);
      console.log(`  dry-run quote: buy 0.1 USDC -> ${ethers.formatUnits(quote1, P.decimals)} ${P.symbol}; sell back -> ~${ethers.formatUnits(back, 6)} USDC`);
      stats.dryRunQuote = { buyOut: quote1.toString(), sellBackOut: back.toString() };
    } else {
      for (let round = 1; round <= rounds; round++) {
        if (stopping) { console.log('Stopped early by signal.'); break; }
        const t0 = Date.now();
        const entry = { pool: P.name, round, ts: new Date().toISOString() };
        try {
          const roundStartBlock = await provider.getBlockNumber();
          if (round % 10 === 1) {
            const gp = await gasGuard();
            if (gp && gp > MAX_GAS_GWEI * 10n ** 9n) { entry.stopped = 'gas-spike'; log(entry); console.log(`${P.label} round ${round}: gas spike — stopping pool.`); break; }
            const uNow = await usdc.balanceOf(CIRCLE);
            if (uNow < MIN_USDC) { entry.stopped = 'budget'; log(entry); console.log(`${P.label} round ${round}: USDC < 55 — stopping pool.`); break; }
          }
          const [rT, rB] = await amm.getReserves();
          const quotedOut = await amm.getAmountOut(BUY_SIZE, rB, rT);
          const minOut = (quotedOut * SLIPPAGE_BPS) / 10000n;
          const tokenBefore = await token.balanceOf(CIRCLE);

          const buy = circleExecute('buy(uint256,uint256)', [BUY_SIZE.toString(), minOut.toString()], P.pool);
          if (!buy.ok) {
            const tokenCheck = await token.balanceOf(CIRCLE);
            if (tokenCheck > tokenBefore) {
              const landed = tokenCheck - tokenBefore;
              console.log(`${P.label} round ${round}: buy CLI failed but ${landed} ${P.symbol} landed — selling back.`);
              const usdcBeforeBack = await usdc.balanceOf(CIRCLE);
              const back = await sellAmount(landed);
              if (back.ok) {
                entry.buyTx = await findSwapTx(roundStartBlock, true);
                entry.tokenReceived = landed.toString();
                entry.sellTx = back.txHash;
                entry.usdcReceived = ((await usdc.balanceOf(CIRCLE)) - usdcBeforeBack).toString();
                entry.buyUrl = entry.buyTx ? `${EXPLORER}/tx/${entry.buyTx}` : null;
                entry.sellUrl = `${EXPLORER}/tx/${back.txHash}`;
                stats.txs += 2; stats.firstTx = stats.firstTx || entry.buyTx; stats.lastTx = back.txHash;
                stats.boughtUsdc += BUY_SIZE; stats.boughtToken += landed;
                stats.soldUsdc += BigInt(entry.usdcReceived); stats.soldToken += landed;
                entry.status = 'recovered'; entry.ms = Date.now() - t0;
                stats.roundsCompleted++; log(entry); continue;
              }
              entry.status = 'buy-landed-sellback-failed'; entry.error = back.error; entry.tokenReceived = landed.toString();
              stats.roundsFailed++; log(entry);
              console.log(`${P.label} round ${round}: sell-back failed — stopping pool.`); break;
            }
            entry.status = 'buy-failed'; entry.error = buy.error; stats.roundsFailed++; log(entry);
            console.log(`${P.label} round ${round}: BUY FAILED (${buy.error})`); continue;
          }
          stats.txs++; stats.firstTx = stats.firstTx || buy.txHash; stats.lastTx = buy.txHash;
          if (buy.networkFee) stats.networkFees += ethers.parseUnits(buy.networkFee, 18);
          entry.buyTx = buy.txHash; entry.buyUrl = `${EXPLORER}/tx/${buy.txHash}`;

          const tokenReceived = (await token.balanceOf(CIRCLE)) - tokenBefore;
          if (tokenReceived <= 0n) { entry.status = 'buy-no-delta'; stats.roundsFailed++; log(entry); console.log(`${P.label} round ${round}: no token delta — stopping pool.`); break; }
          entry.tokenReceived = tokenReceived.toString();
          stats.boughtUsdc += BUY_SIZE; stats.boughtToken += tokenReceived;

          const usdcBefore = await usdc.balanceOf(CIRCLE);
          let sell = await sellAmount(tokenReceived);
          if (!sell.ok) {
            console.log(`${P.label} round ${round}: sell failed (${sell.error}) — checking on-chain before any recovery.`);
            const tokenNow = await token.balanceOf(CIRCLE);
            if (tokenNow <= tokenBefore) {
              const recoveredTx = await findSwapTx(roundStartBlock, false);
              if (recoveredTx) { sell = { ok: true, txHash: recoveredTx }; entry.sellRecovered = 'cli-unreported'; }
            }
            if (!sell.ok) { sell = await sellAmount(tokenReceived); entry.sellRecovered = sell.ok; }
          }
          if (!sell.ok) {
            entry.status = 'sell-failed'; entry.error = sell.error; stats.roundsFailed++; log(entry);
            console.log(`${P.label} round ${round}: SELL FAILED twice — stopping pool.`); break;
          }
          stats.txs++; stats.lastTx = sell.txHash;
          if (sell.networkFee) stats.networkFees += ethers.parseUnits(sell.networkFee, 18);
          entry.sellTx = sell.txHash; entry.sellUrl = `${EXPLORER}/tx/${sell.txHash}`;
          const usdcReceived = (await usdc.balanceOf(CIRCLE)) - usdcBefore;
          entry.usdcReceived = usdcReceived.toString();
          stats.soldUsdc += usdcReceived; stats.soldToken += tokenReceived;
          entry.status = 'ok'; entry.ms = Date.now() - t0;
          stats.roundsCompleted++; log(entry);
          if (round % 25 === 0 || round === rounds) {
            console.log(`${P.label} round ${round}/${rounds} ok — bought ${ethers.formatUnits(stats.boughtUsdc, 6)} / sold ${ethers.formatUnits(stats.soldUsdc, 6)} USDC`);
          }
        } catch (e) {
          entry.status = 'error'; entry.error = e.message.slice(0, 300); stats.roundsFailed++; log(entry);
          console.log(`${P.label} round ${round}: ERROR ${e.message.slice(0, 200)}`);
        }
      }
    }

    const endToken = await token.balanceOf(CIRCLE);
    const endUsdc = await usdc.balanceOf(CIRCLE);
    const [rTEnd, rBEnd] = await amm.getReserves();
    stats.endToken = endToken.toString(); stats.endUsdc = endUsdc.toString();
    stats.tokenDelta = (endToken - startToken).toString();
    stats.usdcDelta = (endUsdc - startUsdc).toString();
    stats.reservesEnd = { token: rTEnd.toString(), usdc: rBEnd.toString() };
    summary.pools[P.name] = {
      ...stats,
      boughtUsdc: stats.boughtUsdc.toString(), soldUsdc: stats.soldUsdc.toString(),
      boughtToken: stats.boughtToken.toString(), soldToken: stats.soldToken.toString(),
      networkFees: stats.networkFees.toString(),
      firstTxUrl: stats.firstTx ? `${EXPLORER}/tx/${stats.firstTx}` : null,
      lastTxUrl: stats.lastTx ? `${EXPLORER}/tx/${stats.lastTx}` : null,
    };
    console.log(`${P.label}: ${stats.roundsCompleted}/${rounds} rounds, ${stats.roundsFailed} failed, ${stats.txs} txs | token delta ${stats.tokenDelta} (expect 0) | USDC delta ${ethers.formatUnits(endUsdc - startUsdc, 6)} | reserves ${ethers.formatUnits(rTEnd, P.decimals)} ${P.symbol} / ${ethers.formatUnits(rBEnd, 6)} USDC`);
  }

  summary.endedAt = new Date().toISOString();
  summary.endUsdc = (await usdc.balanceOf(CIRCLE)).toString();
  if (!dryRun) fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n');
  console.log(`\nDone. Log: ${logPath}\nSummary: ${summaryPath}${dryRun ? ' (dry-run: not written)' : ''}`);
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

// Read-only hourly sniper status check (no signing, no keystore).
// Prints burner DECO + gas balances and SimpleAMM reserves per chain.
'use strict';
const { ethers } = require('ethers');
const { BURNER } = require('./config');
const { providerFor } = require('./provider');
const { loadAmmAddress, AMM_ABI, ERC20_ABI, VOLUME, VOLUME_CHAINS } = require('./volume');

// Daily chains, DogeOS + GIWA treated same as others (deco 2026-12-15).
const HOURLY_CHAINS = ['arc','robinhood','litvm','velana','dogeos','base-sepolia','op-sepolia','giwa'];

async function check(name, chain, decoAddr, ammAddr, baseSymbol, baseDecimals) {
  const provider = providerFor(chain);
  const deco = new ethers.Contract(decoAddr, ERC20_ABI, provider);
  const amm = new ethers.Contract(ammAddr, AMM_ABI, provider);
  const [decoBal, reserves, nativeBal, feeData] = await Promise.all([
    deco.balanceOf(BURNER),
    amm.getReserves(),
    provider.getBalance(BURNER),
    provider.getFeeData(),
  ]);
  console.log(`== ${name} (${chain.name})`);
  console.log(`   burner DECO: ${ethers.formatUnits(decoBal, 18)}`);
  console.log(`   burner ${chain.gasToken.symbol}: ${ethers.formatUnits(nativeBal, chain.gasToken.decimals)}`);
  console.log(`   pool ${ammAddr}: ${ethers.formatUnits(reserves[0], 18)} DECO / ${ethers.formatUnits(reserves[1], baseDecimals)} ${baseSymbol}`);
  console.log(`   gas price: ${feeData.gasPrice ? ethers.formatUnits(feeData.gasPrice, 'gwei') + ' gwei' : 'n/a'}`);
}

async function main() {
  for (const name of HOURLY_CHAINS) {
    const chain = VOLUME_CHAINS[name];
    const vol = VOLUME[name];
    try {
      await check(name, chain, vol.deco, loadAmmAddress(name), vol.baseSymbol, vol.baseDecimals);
    } catch (e) { console.log(`== ${name} FAILED: ${e.message}`); }
  }
}
main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });

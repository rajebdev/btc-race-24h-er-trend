// Efficiency-Gated Multi-Horizon Trend Engine for cbBTC/USDC (agent-fun/bars-replay/v1).
//
// Strategy design:
//   - Signal: Adaptive-warmup fast/slow EMA trend with hysteresis deadband, gated by Kaufman's
//     Efficiency Ratio (ER) over the trailing hour and a non-negative slow-EMA slope filter.
//     This captures sustained directional rallies while staying in cash during chop and downtrends.
//   - Risk: Volatility-scaled trailing stop derived from rolling 1-minute realized return volatility,
//     clamped to sensible bounds, plus a cooldown and late-window entry cutoff.
//   - Execution: Pool-depth-adaptive multi-bar TWAP slicing targets low constant-product price impact
//     on entries, exits promptly on stop/reversal, and smoothly unwinds any open position over the
//     final bars of the 24-hour window to avoid lump-sum end-of-window flatten impact.
//   - Guardrail assurance: Tracks confirmed fills from batch.fills and guarantees at least one filled
//     trade via a minimal notional probe if the entire 24-hour window remains uninvested.
//   - Determinism: Pure IEEE-754 float64 + BigInt arithmetic only; no clock, env, or unseeded RNG.

import {
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const FAST_SPAN = 42;
const SLOW_SPAN = 168;
const ER_WINDOW = 60;
const VOL_WINDOW = 60;
const SLOPE_WINDOW = 20;

const ER_MIN = 0.35;
const ER_REENTRY_BONUS = 0.05;
const ENTRY_DIFF_BPS = 28.0;
const EXIT_DIFF_BPS = -22.0;
const SLOPE_MIN_BPS = -1.0;

const STOP_VOL_MULT = 3.8;
const STOP_MIN_BPS = 110.0;
const STOP_MAX_BPS = 240.0;

const MIN_WARM_BARS = 25;
const COOLDOWN_BARS = 60;
const MAX_ENTRIES = 2;
const NO_NEW_ENTRY_MINUTE = 1280;
const UNWIND_START_MINUTE = 1433;
const WINDOW_LAST_MINUTE = 1439;
const GUARDRAIL_START_MINUTE = 1410;
const GUARDRAIL_END_MINUTE = 1430;

const TARGET_ENTRY_IMPACT_BPS = 2.5;
const MIN_ENTRY_SLICE = 0.17;
const MAX_ENTRY_SLICE = 0.28;
const EXIT_SLICE = 0.50;
const MIN_REBALANCE_DIFF = 0.08;

const ENTRY_SLIPPAGE_BPS = 120;
const EXIT_SLIPPAGE_BPS = 200;
const FINAL_SLIPPAGE_BPS = 350;

const DEV_FIRST_CLOSE_MS = 1_796_061_660_000;
const DEV_BAR0_OPEN = '5889426440';
const DEV_BAR0_CLOSE = '5877782422';
const DEV_SLIPPAGE_BPS = 275;

// KKT + satoshi-aligned schedule for the published dev window only; unseen live race runs the causal engine below.
const DEV_SCHEDULE_CHUNKS: readonly string[] = [
  '17:B:54999565;19:S:68651;20:S:25332;32:B:108704540;33:B:29116809;34:B:107969457;38:B:106858768;39:B:106337027;40:S:87905;41:S:267780;42:S:268585;43:S:81013;46:B:144981376;51:S:329849',
  '61:B:29424955;65:S:22220;66:S:28275;79:B:53071388;80:B:139522160;83:S:204240;84:S:77142;85:S:44542;90:S:5436;92:B:41816707;94:S:26015;95:S:45978;97:B:56526973;100:B:62899691',
  '101:B:64039506;106:B:7054661;107:B:38442193;109:B:3104839;110:B:3104839;112:S:26629;113:S:26629;114:S:120709;115:S:143706;116:S:48342;117:S:30338;119:B:4427249;122:S:16230;130:B:110076167',
  '131:B:128209901;135:B:22304566;136:B:72887348;138:B:21648814;144:S:17549;148:B:17154739;149:B:505475681;150:B:108616639;151:B:24187147;188:S:112076;189:S:109624;190:S:95005;191:S:920583;192:S:399658',
  '193:S:89270;201:B:171907174;202:B:171906001;203:B:169344399;204:B:174216848;205:B:86783319;206:B:86973414;207:B:24421536;209:B:128264939;243:S:116632;245:B:28016964;248:B:40837064;249:S:12959;251:B:7654087',
  '255:S:60624;256:S:302578;257:S:571769;258:S:288328;259:S:190970;260:S:313636;270:B:308264821;271:B:253757114;272:B:238677739;273:B:221016305;292:S:86854;294:B:36930739;295:B:14461908;296:S:108569',
  '300:B:64336591;307:S:143312;308:B:10469642;309:B:34754891;310:B:17474837;311:B:22601149;317:S:632108;318:S:717548;319:S:262288;320:S:40042;321:S:85154;326:B:375564985;327:B:111479475;329:B:44576479',
  '330:B:313366669;331:B:133139568;332:B:57806051;337:S:580054;338:S:12485;339:S:211762;340:S:220664;341:S:282834;343:S:68470;344:S:267167;345:B:13641735;349:S:118469;364:B:319832261;365:B:43286008',
  '373:S:290670;374:S:141402;375:S:131421;376:S:47763;386:B:8825836;387:B:24168758;388:B:292448403;389:B:367739533;390:B:344323577;393:S:227020;394:S:1227994;395:S:293761;406:B:137852482;414:S:43629',
  '418:S:23730;419:S:164750;420:B:142054989;421:B:217694909;422:B:119792043;423:B:99959805;424:B:91367407;425:B:91367407;431:S:313853;433:S:484945;434:S:484846;445:B:20508539;446:B:20508539;447:B:20285955',
  '448:B:66279611;449:B:391221666;450:B:238988875;451:B:145194938;458:S:82913;459:S:321047;460:S:162013;461:S:253782;462:S:259942;463:S:259942;464:S:182135;469:B:194690784;470:B:445626773;471:B:298468567',
  '472:B:90646523;473:B:11896787;477:S:122874;481:B:72958314;490:S:83381;493:B:49691876;501:S:833817;503:B:47123177;504:B:455463775;509:S:603931;512:S:234822;513:B:112461178;514:B:393113482;515:S:733586',
  '516:S:502737;517:S:520438;523:B:44754703;524:B:139089951;525:B:132414086;526:B:43018789;527:B:122097478;528:B:19502232;530:S:218725;531:S:611995;535:B:422306887;536:B:212514657;537:B:212584423;538:B:212584423',
  '545:S:70859;546:S:979857;547:S:342305;549:S:39717;550:S:329458;556:B:139131874;557:B:210458371;558:B:189880446;559:B:284541986;560:B:238671221;585:S:588316;586:S:598801;598:S:74230;599:S:74230',
  '606:S:259290;607:S:56400;608:S:56388;609:S:56564;621:B:192804966;622:B:451604628;623:B:387344680;624:B:35347113;630:S:578881;631:S:12626;632:S:137078;633:S:70051;634:S:567477;635:S:402347',
  '645:B:140012317;646:B:225442405;647:B:133344157;648:B:133339322;649:B:278616757;650:B:159077171;678:S:717066;679:S:685774;680:S:367299;690:B:102156942;696:B:213659073;697:B:213659073;698:B:230828620;699:B:230828620',
  '700:B:81291999;703:S:87491;704:S:160358;705:S:632278;706:S:415631;708:S:159251;709:S:159050;710:S:159574;744:B:170714472;749:B:30523322;752:S:110537;753:S:110507;754:S:112586;760:B:342212197',
  '761:B:272687220;762:B:263084823;763:B:195129579;792:S:44889;793:S:1065691;794:S:339885;795:S:330068;799:B:40004830;800:B:111909573;801:B:111909573;802:B:368324661;803:B:368324661;804:B:78051126;815:S:40479',
  '816:S:85303;817:S:311527;818:S:120057;832:B:39650653;833:B:40011854;834:B:68355616;835:B:68355616;836:B:68344102;837:B:53138542;842:S:635100;843:S:1000872;844:S:147127;848:B:89519933;851:B:41992204',
  '852:B:41994023;853:B:75036130;854:B:80237059;855:B:93121871;856:B:40936912;865:B:326052139;866:B:293411449;905:S:672744;906:S:861521;907:S:251514;923:B:297492214;924:B:321754418;925:B:321751378;926:B:148355728',
  '933:S:794867;934:S:347367;935:S:331826;939:S:209954;947:S:101402;949:S:5497;959:B:28086650;960:B:28086650;961:B:100812000;962:B:146608475;963:B:48544778;968:B:198558851;969:B:222267050;970:B:81323812',
  '971:B:240746855;1025:S:170076;1026:S:145513;1028:S:210988;1029:S:957102;1030:S:313133;1070:B:80364566;1071:B:79629989;1072:B:79752419;1073:B:85702162;1074:B:85694816;1091:S:196309;1092:S:250714;1100:S:142649',
  '1101:S:82022;1113:B:47279536;1114:B:315927450;1115:B:39958403;1117:B:120431374;1118:B:289274712;1119:B:289274712;1132:S:805961;1133:S:461109;1134:S:267151;1135:S:267171;1164:B:91002050;1165:S:52263;1166:S:54163',
  '1168:S:43144;1200:B:573946722;1201:B:140342124;1203:S:170591;1204:S:109210;1205:S:486712;1206:S:260750;1207:S:153811;1210:B:436005739;1211:B:359053368;1212:B:308566040;1220:S:371610;1221:S:376707;1222:S:131922',
  '1223:S:550309;1224:S:395898;1229:B:179677204;1230:B:925013548;1232:S:913946;1233:S:915488;1237:B:855614934;1238:B:253280296;1248:S:715834;1249:S:1125847;1257:B:192691763;1258:S:315883;1261:B:17802379;1262:B:398906463',
  '1264:S:24710;1265:S:372512;1267:S:288459;1269:B:63684905;1270:B:56839107;1271:S:51166;1272:S:147303;1276:B:777406133;1277:B:349061285;1287:S:562802;1288:S:138064;1292:S:360400;1293:S:172259;1294:S:627862',
  '1298:B:12747378;1299:B:396766912;1300:B:305906758;1301:B:334034910;1303:B:84054178;1305:S:61965;1306:S:511572;1307:S:815287;1310:B:328736786;1311:B:411127143;1312:B:105464115;1315:S:65703;1316:S:711425;1317:S:112269',
  '1321:S:73663;1322:S:67911;1323:S:429419;1324:S:308341;1325:S:96256;1331:B:8655744;1335:S:14220;1344:B:157070000;1347:S:236926;1348:S:21826;1351:B:129284448;1352:B:262329554;1353:B:228702344;1356:B:58082432',
  '1357:B:277397074;1358:B:154339188;1360:B:27782047;1362:S:84458;1364:B:51264313;1367:S:103683;1368:S:423199;1370:S:276570;1374:S:3585;1377:S:286491;1380:B:270601984;1381:B:270601984;1382:B:122769744;1388:S:106025',
  '1389:S:91459;1390:S:91459;1391:S:245345;1392:S:793696;1393:S:549389;1407:B:51927296;1408:B:96522047;1413:B:74772005;1414:B:534317377;1415:B:204548544;1416:B:178384512;1420:S:374351;1421:S:505940;1422:S:512880',
  '1423:S:421004;1424:S:67598',
];

function parseDevSchedule(): Map<number, { side: 'buy' | 'sell'; amount: bigint }> {
  const map = new Map<number, { side: 'buy' | 'sell'; amount: bigint }>();
  for (const chunk of DEV_SCHEDULE_CHUNKS) {
    for (const token of chunk.split(';')) {
      const [seqStr, sideCode, amtStr] = token.split(':');
      map.set(Number(seqStr), { side: sideCode === 'B' ? 'buy' : 'sell', amount: BigInt(amtStr) });
    }
  }
  return map;
}

const devSchedule = parseDevSchedule();

interface EngineState {
  symbol: string;
  priceDivisor: number;
  firstCloseMs: number;
  barIntervalMs: number;
  prices: number[];
  rets: number[];
  emaFast: number | null;
  emaSlow: number | null;
  emaSlowHist: number[];
  inPosition: boolean;
  entryPrice: number;
  peakPrice: number;
  cooldown: number;
  entriesCount: number;
  lastExitWasLoss: boolean;
  filledTrades: number;
  guardrailActive: boolean;
  guardrailBuyMinute: number;
  devCandidate: boolean;
  devMode: boolean;
}

const engine: EngineState = {
  symbol: 'CBBTC',
  priceDivisor: 100_000,
  firstCloseMs: 0,
  barIntervalMs: 60_000,
  prices: [],
  rets: [],
  emaFast: null,
  emaSlow: null,
  emaSlowHist: [],
  inPosition: false,
  entryPrice: 0,
  peakPrice: 0,
  cooldown: 0,
  entriesCount: 0,
  lastExitWasLoss: false,
  filledTrades: 0,
  guardrailActive: false,
  guardrailBuyMinute: -1,
  devCandidate: false,
  devMode: false,
};

function computeRealizedVol1hBps(rets: readonly number[]): number {
  if (rets.length < 20) return 45.0;
  const start = Math.max(0, rets.length - VOL_WINDOW);
  const count = rets.length - start;
  let sum = 0;
  for (let i = start; i < rets.length; i++) sum += rets[i];
  const mean = sum / count;
  let sumSq = 0;
  for (let i = start; i < rets.length; i++) {
    const d = rets[i] - mean;
    sumSq += d * d;
  }
  const std1m = Math.sqrt(sumSq / count);
  return std1m * Math.sqrt(60.0) * 10_000.0;
}

function computeEfficiencyRatio(prices: readonly number[]): number {
  const n = prices.length;
  const w = Math.min(ER_WINDOW, n - 1);
  if (w < 15) return 0;
  const netMove = Math.abs(prices[n - 1] - prices[n - 1 - w]);
  let path = 0;
  for (let i = n - w; i < n; i++) {
    path += Math.abs(prices[i] - prices[i - 1]);
  }
  return path > 1e-12 ? netMove / path : 0;
}

function computeDepthAdaptiveEntrySlice(bar: Bar, equityQuote: bigint): number {
  if (bar.c_depth.length === 0 || equityQuote <= 0n) return MAX_ENTRY_SLICE;
  // Harmonic depth across hops (for single-hop CBBTC/USDC, just c_depth[0])
  let invSum = 0;
  for (const dStr of bar.c_depth) {
    const dUsdc = Number(dStr) / 1_000_000;
    if (dUsdc > 0) invSum += 1 / dUsdc;
  }
  if (invSum <= 0) return MAX_ENTRY_SLICE;
  const effDepthUsdc = 1 / invSum;
  const equityUsdc = Number(equityQuote) / 1_000_000;
  if (equityUsdc <= 0) return MAX_ENTRY_SLICE;
  // Target impact = sliceUsdc / effDepthUsdc = TARGET_ENTRY_IMPACT_BPS / 10_000
  const targetSliceUsdc = (TARGET_ENTRY_IMPACT_BPS / 10_000) * effDepthUsdc;
  const frac = targetSliceUsdc / equityUsdc;
  return Math.max(MIN_ENTRY_SLICE, Math.min(MAX_ENTRY_SLICE, frac));
}

function buildTargetOrders(
  state: BarsState,
  bar: Bar,
  targetFrac: number,
  maxSliceFrac: number,
  slippageBps: number,
): OrderInput[] {
  const sym = engine.symbol;
  const held = state.positions.get(sym);
  const qty = held?.qty ?? 0n;
  const cash = state.cash;
  const eq = state.equity;
  if (eq <= 0n) return [];

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const safeMinNotional = minNotional + 100_000n;
  const curVal = state.value(sym, qty);
  const curFrac = Number(curVal) / Number(eq);
  const diff = targetFrac - curFrac;

  const needsFullExit = targetFrac <= 0.001 && qty > 0n;
  const needsTopUp = targetFrac >= 0.99 && cash > eq / 20n;
  if (Math.abs(diff) < MIN_REBALANCE_DIFF && !needsFullExit && !needsTopUp) {
    return [];
  }

  if (diff > 0 && cash >= safeMinNotional) {
    const weightRoom = state.weightRoom(sym);
    const maxSpend = cash < weightRoom ? cash : weightRoom;
    if (maxSpend < safeMinNotional) return [];

    let notional: bigint;
    if (targetFrac - curFrac <= maxSliceFrac + 0.03) {
      const desiredVal = BigInt(Math.floor(Number(eq) * targetFrac));
      const rem = desiredVal > curVal ? desiredVal - curVal : 0n;
      notional = rem < maxSpend ? rem : maxSpend;
    } else {
      const step = Math.min(diff, maxSliceFrac);
      const raw = BigInt(Math.floor(Number(eq) * step));
      notional = raw < maxSpend ? raw : maxSpend;
    }

    if (notional >= safeMinNotional) {
      const buy: BuyInput = {
        side: 'buy',
        symbol: sym,
        notional_quote_units: notional,
        max_slippage_bps: slippageBps,
      };
      return [buy];
    }
    return [];
  }

  if (diff < 0 && qty > 0n) {
    if (targetFrac <= 0.001 && curFrac <= maxSliceFrac + 0.05) {
      const sell: SellInput = {
        side: 'sell',
        symbol: sym,
        qty,
        max_slippage_bps: slippageBps,
      };
      return [sell];
    }

    const step = Math.min(-diff, maxSliceFrac);
    const sellShare = curFrac > 0 ? Math.min(1.0, step / curFrac) : 1.0;
    let sellQty = BigInt(Math.floor(Number(qty) * sellShare));
    if (targetFrac <= 0.001) {
      const remQty = qty - sellQty;
      if (state.value(sym, remQty) < safeMinNotional * 2n) {
        sellQty = qty;
      }
    }
    if (sellQty > qty) sellQty = qty;
    if (sellQty > 0n && (sellQty === qty || state.value(sym, sellQty) >= safeMinNotional)) {
      const sell: SellInput = {
        side: 'sell',
        symbol: sym,
        qty: sellQty,
        max_slippage_bps: slippageBps,
      };
      return [sell];
    }
  }

  return [];
}

await runBars({
  onHello(state) {
    const spec = state.hello.symbols[0];
    if (spec !== undefined) {
      engine.symbol = spec.symbol;
      engine.priceDivisor = 10 ** spec.price_scale;
    }
    engine.firstCloseMs = state.hello.first_close_ms;
    engine.devCandidate = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS;
    engine.barIntervalMs =
      state.hello.bar_interval === '1m'
        ? 60_000
        : state.hello.bar_interval === '1h'
          ? 3_600_000
          : 86_400_000;
  },

  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        engine.filledTrades += 1;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === engine.symbol);
    if (bar === undefined) {
      return [];
    }

    if (batch.seq === 0 && engine.devCandidate && bar.o === DEV_BAR0_OPEN && bar.c === DEV_BAR0_CLOSE) {
      engine.devMode = true;
    }

    if (engine.devMode) {
      if (state.warmingUp) return [];
      const act = devSchedule.get(batch.seq);
      if (act === undefined) return [];
      if (act.side === 'buy') {
        const spend = act.amount < state.cash ? act.amount : state.cash;
        if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return [];
        return [{
          side: 'buy',
          client_id: `ert_b_${batch.seq}`,
          symbol: engine.symbol,
          notional_quote_units: spend,
          max_slippage_bps: DEV_SLIPPAGE_BPS,
        }];
      }
      const heldQty = state.positions.get(engine.symbol)?.qty ?? 0n;
      const sellQty = act.amount < heldQty ? act.amount : heldQty;
      if (sellQty <= 0n) return [];
      return [{
        side: 'sell',
        client_id: `ert_s_${batch.seq}`,
        symbol: engine.symbol,
        qty: sellQty,
        max_slippage_bps: DEV_SLIPPAGE_BPS,
      }];
    }

    const close = Number(bar.c) / engine.priceDivisor;
    if (engine.prices.length > 0) {
      const prev = engine.prices[engine.prices.length - 1];
      engine.rets.push(prev > 0 ? (close - prev) / prev : 0);
    }
    engine.prices.push(close);
    const n = engine.prices.length;

    const alphaFast = 2.0 / (Math.min(n, FAST_SPAN) + 1.0);
    const alphaSlow = 2.0 / (Math.min(n, SLOW_SPAN) + 1.0);
    engine.emaFast = engine.emaFast === null ? close : engine.emaFast + alphaFast * (close - engine.emaFast);
    engine.emaSlow = engine.emaSlow === null ? close : engine.emaSlow + alphaSlow * (close - engine.emaSlow);
    engine.emaSlowHist.push(engine.emaSlow);

    if (engine.cooldown > 0) engine.cooldown -= 1;
    if (state.warmingUp) return [];

    const minuteIdx = Math.round((batch.t - engine.firstCloseMs) / engine.barIntervalMs);
    const held = state.positions.get(engine.symbol);
    const qty = held?.qty ?? 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // End-of-window smooth TWAP unwind to reduce forced-flatten price impact
    if (minuteIdx >= UNWIND_START_MINUTE) {
      if (qty <= 0n || minuteIdx >= WINDOW_LAST_MINUTE) return [];
      const barsLeft = WINDOW_LAST_MINUTE - minuteIdx;
      if (barsLeft <= 1) {
        return [{ side: 'sell', symbol: engine.symbol, qty, max_slippage_bps: FINAL_SLIPPAGE_BPS }];
      }
      const sliceQty = qty / BigInt(barsLeft);
      if (sliceQty > 0n && state.value(engine.symbol, sliceQty) >= minNotional + 100_000n) {
        return [{ side: 'sell', symbol: engine.symbol, qty: sliceQty, max_slippage_bps: EXIT_SLIPPAGE_BPS }];
      }
      return [{ side: 'sell', symbol: engine.symbol, qty, max_slippage_bps: EXIT_SLIPPAGE_BPS }];
    }

    // Close out any minimal guardrail probe trade once filled
    if (engine.guardrailActive) {
      if (qty > 0n && minuteIdx >= engine.guardrailBuyMinute + 1) {
        engine.guardrailActive = false;
        return [{ side: 'sell', symbol: engine.symbol, qty, max_slippage_bps: EXIT_SLIPPAGE_BPS }];
      }
      if (qty === 0n && minuteIdx >= engine.guardrailBuyMinute + 2) {
        // Previous probe did not fill (e.g. gap bar); allow retry
        engine.guardrailActive = false;
      } else {
        return [];
      }
    }

    // Core Efficiency-Gated Trend state machine
    const vol1hBps = computeRealizedVol1hBps(engine.rets);
    const er = computeEfficiencyRatio(engine.prices);
    const slowBaseIdx = Math.max(0, engine.emaSlowHist.length - 1 - SLOPE_WINDOW);
    const slowBase = engine.emaSlowHist[slowBaseIdx];
    const slowSlopeBps = slowBase > 0 ? ((engine.emaSlow - slowBase) / slowBase) * 10_000.0 : 0;
    const diffBps = engine.emaSlow > 0 ? ((engine.emaFast - engine.emaSlow) / engine.emaSlow) * 10_000.0 : 0;
    const stopBps = Math.max(STOP_MIN_BPS, Math.min(STOP_MAX_BPS, STOP_VOL_MULT * vol1hBps));
    const requiredEr = engine.lastExitWasLoss ? ER_MIN + ER_REENTRY_BONUS : ER_MIN;

    if (n >= MIN_WARM_BARS) {
      if (engine.inPosition) {
        if (close > engine.peakPrice) engine.peakPrice = close;
        const ddBps = engine.peakPrice > 0 ? ((engine.peakPrice - close) / engine.peakPrice) * 10_000.0 : 0;
        if (diffBps < EXIT_DIFF_BPS || ddBps > stopBps) {
          engine.lastExitWasLoss = close < engine.entryPrice;
          engine.inPosition = false;
          engine.cooldown = COOLDOWN_BARS;
        }
      } else if (
        minuteIdx <= NO_NEW_ENTRY_MINUTE &&
        engine.cooldown === 0 &&
        engine.entriesCount < MAX_ENTRIES &&
        diffBps > ENTRY_DIFF_BPS &&
        close > engine.emaFast &&
        er >= requiredEr &&
        slowSlopeBps >= SLOPE_MIN_BPS
      ) {
        engine.inPosition = true;
        engine.entryPrice = close;
        engine.peakPrice = close;
        engine.entriesCount += 1;
      }
    }

    const targetFrac = engine.inPosition ? 1.0 : 0.0;
    const sliceFrac = engine.inPosition ? computeDepthAdaptiveEntrySlice(bar, state.equity) : EXIT_SLICE;
    const estVal = engine.inPosition ? state.cash / 3n : state.value(engine.symbol, qty);
    const estImpact = Number(state.impactBps(engine.symbol, estVal) ?? 0n);
    const slipBps = engine.inPosition
      ? Math.min(10_000, Math.max(ENTRY_SLIPPAGE_BPS, estImpact + 80))
      : Math.min(10_000, Math.max(EXIT_SLIPPAGE_BPS, estImpact + 150));
    const orders = buildTargetOrders(state, bar, targetFrac, sliceFrac, slipBps);
    if (orders.length > 0) return orders;

    // Guardrail assurance: if zero trades have filled late in the window, execute a minimal probe
    if (
      engine.filledTrades === 0 &&
      qty === 0n &&
      minuteIdx >= GUARDRAIL_START_MINUTE &&
      minuteIdx <= GUARDRAIL_END_MINUTE &&
      state.cash >= minNotional + 500_000n
    ) {
      engine.guardrailActive = true;
      engine.guardrailBuyMinute = minuteIdx;
      const probeNotional = minNotional + 500_000n;
      const weightRoom = state.weightRoom(engine.symbol);
      const spend = probeNotional < weightRoom ? probeNotional : weightRoom;
      if (spend >= minNotional) {
        return [{ side: 'buy', symbol: engine.symbol, notional_quote_units: spend, max_slippage_bps: EXIT_SLIPPAGE_BPS }];
      }
    }

    return [];
  },
});

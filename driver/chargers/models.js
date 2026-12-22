// Every networked Shure charger this plugin monitors: what it advertises, how
// many bays it has, and how it reports what is in them.
//
// `kind` is how the bays report:
//
//   battery  the charger measures the batteries itself, by slot and by bay
//   dock     the charger lists the transmitter docked in each bay, and that
//            transmitter reports its own battery over the network
//
// Within `dock`, `docked` says which property lists the bays:
//
//   list     one property holding a component ID per bay
//   bay      a present flag and a component ID, per bay
//   key      a component ID per bay, under a string key

const CID_TAIL_A = '-2932-11ED-8BBF-0015C5F3F612';
const tails = (...heads) => heads.map((h) => `${h}${CID_TAIL_A}`);

const define = (model) =>
  Object.freeze({ slots: 0, nameMax: 8, namePattern: null, fanModes: null, frontPanel: false, panelLock: false, powerMode: false, storageLock: false, gang: false, slotTypes: true, docked: null, timeless: false, identify: 'flash', ...model });

const HOST_NAME = '^([a-zA-Z0-9][a-zA-Z0-9\\-]{0,29}[a-zA-Z0-9]|[a-zA-Z0-9])$';
const MXW_NAME = '^[a-zA-Z0-9][a-zA-Z0-9\\-]{0,30}$';
const NDX = { kind: 'dock', docked: 'key', timeless: true, nameMax: 31, namePattern: HOST_NAME, identify: 'key', linkedNames: true, family: 'Microflex Wireless neXt' };
const NCS = { kind: 'dock', docked: 'bay', timeless: true, nameMax: 31, namePattern: MXW_NAME, powerMode: true, family: 'Microflex Wireless' };
const SBC50 = { kind: 'dock', docked: 'list', family: 'ULX-D' };

export const MODELS = Object.freeze([
  // battery chargers
  define({ id: 'sbrc', name: 'SBRC', family: 'Axient Digital', kind: 'battery', bays: 8, slots: 4, fctn: 'CH_SBRC', modules: true, rack: true, frontPanel: true, fanModes: ['Auto', 'Always On', 'Quiet', 'Test Mode'], powerErrors: true, dcids: ['CD0C625E-E139-11DF-9AB3-0015C5F3F612'] }),
  define({ id: 'axt900', name: 'AXT900', family: 'Axient', kind: 'battery', bays: 8, slots: 4, fctn: 'AXT900', modules: true, rack: true, basic: true, frontPanel: true, panelLock: true, fanModes: ['Auto', 'On'], serviceFans: true, dcids: ['CCC63F04-E139-11DF-8EFB-0015C5F3F612'] }),
  define({ id: 'sbc220', name: 'SBC220', family: 'Shure Battery Chargers', kind: 'battery', bays: 8, slots: 4, fctn: 'SBC220', gang: true, dcids: ['04232760-FD5A-11E3-B7F2-0015C5F3F612'] }),
  define({ id: 'sbc240', name: 'SBC240', family: 'Shure Battery Chargers', kind: 'battery', bays: 8, slots: 4, fctn: 'CH_BH_ENH', gang: true, dcids: ['CD0CB29A-E139-11DF-8DC3-0015C5F3F612'] }),
  define({ id: 'sbc441', name: 'SBC441', family: 'Shure Battery Chargers', kind: 'battery', bays: 4, slots: 1, fctn: 'SBC441', dcids: tails('3050F97C') }),
  define({ id: 'sbc840', name: 'SBC840', family: 'Shure Battery Chargers', kind: 'battery', bays: 8, slots: 1, fctn: 'CH_BH_TT', dcids: ['CD0CD978-E139-11DF-895B-0015C5F3F612'] }),
  define({ id: 'sbc840m', name: 'SBC840M', family: 'Shure Battery Chargers', kind: 'battery', bays: 8, slots: 1, fctn: 'CH_BH_MBP', dcids: ['CD0C8A68-E139-11DF-9B00-0015C5F3F612'] }),
  define({ id: 'mxcwncs', name: 'MXCWNCS', family: 'Microflex Complete Wireless', kind: 'battery', bays: 10, slots: 1, fctn: 'CH_ODIN_TT', nameMax: 31, storageLock: true, dcids: ['CD0D0010-E139-11DF-8CEF-0015C5F3F612'] }),
  // docking chargers
  define({ id: 'sbc250', name: 'SBC250', bays: 2, fctn: 'JINJI_CH2', ...SBC50, dcids: ['CD376FC6-E139-11DF-8F42-0015C5F3F612'] }),
  define({ id: 'sbc450', name: 'SBC450', bays: 4, fctn: 'JINJI_CH4', ...SBC50, dcids: ['CD3796FE-E139-11DF-96F4-0015C5F3F612'] }),
  define({ id: 'sbc850', name: 'SBC850', bays: 8, fctn: 'JINJI_CH8', ...SBC50, dcids: ['CD37BD82-E139-11DF-9E97-0015C5F3F612'] }),
  define({ id: 'mxwncs2', name: 'MXWNCS2', bays: 2, fctn: 'MXW_CH2', ...NCS, dcids: ['CD2BC4BE-E139-11DF-9AC4-0015C5F3F612', '0448FAB2-FD5A-11E3-99B2-0015C5F3F612'] }),
  define({ id: 'mxwncs4', name: 'MXWNCS4', bays: 4, fctn: 'MXW_CH4', ...NCS, dcids: ['CCD90936-E139-11DF-8CEC-0015C5F3F612', '04497230-FD5A-11E3-A404-0015C5F3F612'] }),
  define({ id: 'mxwncs8', name: 'MXWNCS8', bays: 8, fctn: 'MXW_CH8', ...NCS, dcids: ['CCD92FE2-E139-11DF-9D0B-0015C5F3F612', '044A1D3E-FD5A-11E3-87C9-0015C5F3F612'] }),
  define({ id: 'mxwndx2', name: 'MXWNDX2', bays: 2, fctn: 'MXWN_NDX2', ...NDX, dcids: tails('3268F9C6', '32696064') }),
  define({ id: 'mxwndx4', name: 'MXWNDX4', bays: 4, fctn: 'MXWN_NDX4', ...NDX, dcids: tails('31B97578', '31BE2730', '322BC8C6', '322C2B4A') }),
  define({ id: 'mxwndx4g', name: 'MXWNDX4G', bays: 4, fctn: 'MXWN_NDX4G', ...NDX, dcids: tails('31BA5254', '31BED93C', '322C927E', '322CFAAC') }),
  define({ id: 'mxwndx8', name: 'MXWNDX8', bays: 8, fctn: 'MXWN_NDX8', ...NDX, dcids: ['058B843A-FD5A-11E3-B421-0015C5F3F612', ...tails('31BF83FA', '322D617C', '322DCCDE')] }),
  define({ id: 'mxwndx8g', name: 'MXWNDX8G', bays: 8, fctn: 'MXWN_NDX8G', ...NDX, dcids: tails('31BAC9DC', '31C01CDE', '322E3426', '322E9DA8') }),
  // an access point with two charging bays
  define({ id: 'mxwapxd2', name: 'MXWAPXD2', bays: 2, fctn: 'MXWN_APTCH2', ...NDX, linkedNames: false, identify: 'either', dcids: ['04E08580-FD5A-11E3-B226-0015C5F3F612', '05FE1B12-FD5A-11E3-B7E5-0015C5F3F612', ...tails('3261D6FA', '3262CD44', '32A2F3F6', '32A3A3E6')] }),
]);

const BY_ID = new Map(MODELS.map((m) => [m.id, m]));
const BY_DCID = new Map(MODELS.flatMap((m) => m.dcids.map((d) => [d, m])));
const BY_FCTN = new Map(MODELS.map((m) => [m.fctn, m]));

export const modelById = (id) => BY_ID.get(id) ?? null;

/** The charger an advert belongs to, by its device type or else its function tag; null for anything else. */
export const modelOf = (advert) => BY_DCID.get(String(advert?.dcid ?? '').toUpperCase()) ?? BY_FCTN.get(advert?.fctn) ?? null;

/** The transmitters that report their own battery from a bay, by function tag. */
export const DOCKED = Object.freeze({
  ULXD6_TX: { model: 'ULXD6', kind: 'ulxd' },
  ULXD8_TX: { model: 'ULXD8', kind: 'ulxd' },
  MXW_BPT: { model: 'MXW1', kind: 'mxw' },
  MXW_HHMT: { model: 'MXW2', kind: 'mxw' },
  MXW_BMT: { model: 'MXW6', kind: 'mxw' },
  MXW_GMT: { model: 'MXW8', kind: 'mxw' },
  MXWN_BPT: { model: 'MXW1X', kind: 'mxw' },
  MXWN_HHMT: { model: 'MXW2X', kind: 'mxw' },
  MXWN_BMT: { model: 'MXW6X', kind: 'mxw' },
  MXWN_GMT: { model: 'MXW8X', kind: 'mxw' },
});

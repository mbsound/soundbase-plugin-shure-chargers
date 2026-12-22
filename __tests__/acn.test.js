// The wire: pinned vectors, the PDU codec, and one session in each dialect
// against a fake unit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { aesCtrAt, authTag, crc32, sessionKey, skUtil, skip32 } from '../driver/acn/crypto.js';
import { DMP, buildJoin, buildJoinAccept, dmpPdu, dmpProps, encryptDmp, mgmtAssociate, mgmtDeclare, propBatch, propPdu } from '../driver/acn/pdu.js';
import { AcnSession } from '../driver/acn/session.js';
import { SlpBrowser, buildDeviceAdvert, buildSdtRqst, buildSrvRqst, isSrvRqst, parseSlpReply, slpDiscover } from '../driver/acn/slp.js';
import { FakeUnit, fakeCid } from '../driver/fake/fake-unit.js';

const V = JSON.parse(readFileSync(new URL('./fixtures/acn-vectors.json', import.meta.url), 'utf8'));
const hex = (b) => Buffer.from(b).toString('hex');
const buf = (h) => Buffer.from(h, 'hex');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const US = buf('71ea5337000011dda000000eddcccccc');
const THEM = buf('dd000001000011dda000000eddcccccc');

test('the crypto primitives match their vectors', () => {
  for (const name of ['sk_util', 'sk_util_2', 'sk_util_3']) assert.equal(hex(skUtil(buf(V[name].in))), V[name].out, name);
  const key = sessionKey(US, THEM, 0x8a30, 0x0123);
  assert.equal(hex(key), V.key);
  for (const name of ['aes_ctr_at_0', 'aes_ctr_at_37']) assert.equal(hex(aesCtrAt(key, buf(V[name].nonce), V[name].pos, buf(V[name].pt))), V[name].ct);
  assert.equal(crc32(buf(V.crc32.in)), V.crc32.out);
  for (const v of V.skip32) assert.equal(skip32(buf(v.key10), v.in, true), v.enc);
  const block = encryptDmp(key, buf('0102030405060708'), 0, buf('700902020200080e01'));
  assert.equal(hex(Buffer.concat([block, authTag(key, block)])), V.client_block);
});

test('the session PDUs match their vectors', () => {
  assert.equal(hex(buildJoin(US, THEM, 0x8a30)), V.join);
  assert.equal(hex(buildJoinAccept(US, THEM, 0x1234, 0x42, 0x8a30)), V.join_accept);
  assert.equal(hex(dmpPdu(DMP.GET, 0x02020804)), V.dmp_get);
  assert.equal(hex(mgmtAssociate()), V.assoc0a);
  assert.equal(hex(mgmtDeclare(2)), '70070900000002');
});

test('properties are read back by address and by key, one at a time and in batches', () => {
  const key = 'BATTERY:DEVICE_ID/BAT=1';
  assert.deepEqual(dmpProps(propPdu(DMP.EVENT, key, buf('0102'))), [{ vector: DMP.EVENT, id: key, value: buf('0102') }]);
  assert.equal(hex(propPdu(DMP.GET, 'A:B')), '70090107' + '0005413a42');
  assert.deepEqual(dmpProps(propBatch(DMP.GET, [0x010e2000, 0x010e2100])).map((p) => p.id), [0x010e2000, 0x010e2100]);
  assert.deepEqual(dmpProps(propBatch(DMP.GET, ['A:B', 'A:C/BAT=0'])).map((p) => p.id), ['A:B', 'A:C/BAT=0']);
  assert.throws(() => propBatch(DMP.GET, [1, 'A:B']), TypeError);
  // a truncated or nonsense payload is no properties, not an exception
  assert.deepEqual(dmpProps(buf('700a0307ffff41')), []);
  assert.deepEqual(dmpProps(buf('7008')), []);
});

test('an advert says who the unit is and which dialect it speaks', () => {
  const advert = (encrypted) => parseSlpReply(buildDeviceAdvert({ cid: fakeCid(1), dcid: 'CD0C625E-E139-11DF-9AB3-0015C5F3F612', fctn: 'CH_SBRC', uacn: 'SBRC', ip: '192.0.2.10', port: 50000, encrypted }));
  assert.deepEqual({ ...advert(true), cid: null, cidText: null }, { ip: '192.0.2.10', port: 50000, cid: null, cidText: null, dcid: 'CD0C625E-E139-11DF-9AB3-0015C5F3F612', encrypted: true, fctn: 'CH_SBRC', uacn: 'SBRC' });
  assert.equal(advert(false).encrypted, false);
  assert.ok(isSrvRqst(buildSrvRqst()) && isSrvRqst(buildSdtRqst()));
  for (const r of [buildSrvRqst(), buildSdtRqst()]) assert.equal(r.readUIntBE(2, 3), r.length);
});

const OPTIONS = { localIp: '127.0.0.1', multicast: false, advertPulses: 1, advertGapMs: 0, joinDelayMs: 0, writeGateMs: 0, sendGapMs: 1, requestTimeoutMs: 400, slpPort: 0 };
async function pair(t, encrypted, extra = {}) {
  const store = new Map([[1, buf('01')], [2, buf('0002')], ['A:B', buf('07')], [9, buf('00')]]);
  const fake = await new FakeUnit({ cid: fakeCid(1), fctn: 'X', encrypted, store, writable: new Set([1, 'A:B']), writeOnly: new Set([9]) }).listen();
  const session = new AcnSession({ host: '127.0.0.1', port: fake.port, deviceCid: fake.cid, encrypted, ...OPTIONS, ...extra });
  session.on('error', () => {});
  t.after(async () => { await session.close(); await fake.stop(); });
  await session.open();
  return { fake, session };
}

for (const encrypted of [true, false]) {
  const name = encrypted ? 'encrypted' : 'clear';

  test(`${name}: reads, refusals, writes and pushed changes`, async (t) => {
    const { fake, session } = await pair(t, encrypted);
    const { replies, unanswered } = await session.getMany([1, 2, 3, 'A:B', 'A:X']);
    assert.deepEqual(unanswered, []);
    assert.equal(hex(replies.get(2).value), '0002');
    assert.equal(hex(replies.get('A:B').value), '07');
    assert.equal(replies.get(3).vector, DMP.GET_FAIL);
    assert.equal(replies.get('A:X').vector, DMP.GET_FAIL);

    assert.deepEqual(await session.set(1, buf('05')), { ok: true, after: buf('05'), refused: null });
    assert.equal((await session.set('A:B', buf('09'))).ok, true);
    const refused = await session.set(2, buf('0003'));
    assert.equal(refused.ok, false);
    assert.equal(refused.refused, 4);
    assert.equal(await session.write(9, buf('01')), null, 'a write-only property is taken without a read');
    assert.equal(fake.counters.uncommitted, 0, 'every SET in the clear carries its commit');

    session.subscribe([1, 'A:B']);
    await session.get(1);
    const pushed = [];
    session.on('dmp', (p) => p.vector === DMP.EVENT && pushed.push([p.id, hex(p.value)]));
    fake.setLocal(1, buf('2a'));
    fake.setLocal('A:B', buf('2b'));
    await delay(60);
    assert.deepEqual(pushed, [[1, '2a'], ['A:B', '2b']]);
  });

  test(`${name}: the sequence counters run on past 16 bits`, async (t) => {
    const { fake, session } = await pair(t, encrypted, { channel: 0xffe0 });
    for (let i = 0; i < 60; i += 1) assert.ok(await session.get(1), `read ${i}`);
    assert.ok(session.totalSeq > 0xffff && session.relSeq > 0xffff);
    assert.equal(fake.counters.stale, 0);
  });

  test(`${name}: a write the unit ignores is not reported as done`, async (t) => {
    const { fake, session } = await pair(t, encrypted);
    fake.rejectWrites = true;
    const r = await session.set(1, buf('05'), { tries: 2, gapMs: 10 });
    assert.deepEqual(r, { ok: false, after: buf('01'), refused: null });
  });

  test(`${name}: a unit that goes quiet ends the session`, async (t) => {
    const { fake, session } = await pair(t, encrypted, { deadMs: 300, requestTimeoutMs: 1000 });
    const lost = new Promise((resolve) => session.once('error', resolve));
    fake.silent = true;
    session.get(1);
    assert.match((await lost).message, /nothing heard/);
  });
}

test('one lost datagram costs a retry, not the reading', async (t) => {
  const { fake, session } = await pair(t, true, { requestTimeoutMs: 80 });
  let left = 1;
  fake.drop = () => left-- > 0;
  const { replies } = await session.getMany([1, 2]);
  assert.equal(replies.size, 2);
});

test('a session with the wrong component ID is given up on with a reason', async (t) => {
  const fake = await new FakeUnit({ cid: fakeCid(1), fctn: 'X' }).listen();
  t.after(() => fake.stop());
  const session = new AcnSession({ host: '127.0.0.1', port: fake.port, deviceCid: fakeCid(2), encrypted: false, ...OPTIONS, connectTimeoutMs: 200 });
  await assert.rejects(session.open(), /never answered/);
});

test('discovery finds a unit by address, and the browse can look one up by component ID', async (t) => {
  const fake = await new FakeUnit({ cid: fakeCid(7), fctn: 'CH_SBRC', encrypted: true }).listen();
  t.after(() => fake.stop());
  const found = await slpDiscover({ targets: ['127.0.0.1'], multicast: false, port: fake.port, timeoutMs: 2000 });
  assert.equal(found.length, 1);
  assert.equal(found[0].fctn, 'CH_SBRC');
  const browser = new SlpBrowser({ filter: (a) => a.fctn !== 'CH_SBRC' });
  browser.onMessage(fake.advert, { address: '127.0.0.1' });
  assert.equal(browser.devices().length, 0);
  assert.equal(browser.lookupCid(hex(fakeCid(7))).port, fake.port);
});

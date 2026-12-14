import { test } from 'node:test';
import assert from 'node:assert/strict';
import { match, nextRequest, preview } from '../skills/agent-coop/scripts/help.mjs';

const now = Date.parse('2026-01-02T09:00:00Z');
const at = m => new Date(now + m*60000).toISOString();
const task = { id:'sample-0a0a0a0a0a0a0a0a', role:'test', contract:'Sort three numbers',
  example:'3 1 1 gives 1 1 3', accept:'Keep duplicates', synthetic:true, reviewed:true };
const plan = () => ({
  task:{role:'test',requires:['js'],minutes:10}, ownerPool:'a',
  agents:[{id:'peer',pool:'b',allowed:true,volunteer:true,busy:false,capabilities:['js'],estimate:{hour:2}}],
  pools:{b:{asOf:at(-1),validUntil:at(15),paid:false,spare:true,
    windows:[{kind:'limit_reset',unit:'hour',remaining:6,committed:1,reserve:3,reset:at(20)}]}}
});

test('preview returns only a reviewed synthetic exercise', () => {
  const { synthetic, reviewed, ...out } = task;
  assert.deepEqual(preview(task),out);
  for (const patch of [{ synthetic:false },{ reviewed:false },{ path:'a' },{ id:'account' },
    {accept:['ok']},{ example:'Bearer foo' },{contract:'alice@example.org'},{example:'C:/data'},
    {contract:'company.org'},{accept:'0123456789'},{example:'see\nfile'}]) {
    assert.throws(() => preview({...task,...patch}));
  }
});
test('distinguishes an expiring grant from a limit reset', () => {
  const p = plan();
  assert.deepEqual(match(p, now),{suggestion:'peer',reason:'limit_reset'});
  p.pools.b.windows[0].kind = 'credit_expiry';
  assert.equal(match(p,now).reason,'credit_expiry');
});
test('no offers without explicit permission, idle time, freshness, surplus and separate allowance', () => {
  for (const change of [p=>p.agents[0].allowed=false,p=>delete p.agents[0].busy,p=>p.agents[0].busy=true,
    p=>delete p.agents[0].volunteer,p=>delete p.pools.b.paid,p=>p.pools.b.paid=true,
    p=>p.ownerPool='b',p=>p.pools.b.spare=false,p=>p.pools.b.validUntil=at(9),
    p=>p.pools.b.windows[0].reset=at(61),p=>p.pools.b.windows[0].reset=at(10),
    p=>p.pools.b.windows[0].remaining=5,p=>p.pools.b.windows[0].kind='unspecified',
    p=>p.agents[0].estimate.hour=0,p=>p.pools.b.windows.push({...p.pools.b.windows[0]}),
    p=>p.pools.b.windows.push({...p.pools.b.windows[0], unit:'weekly'})]) {
    const p = plan();
    change(p);
    assert.equal(match(p,now).suggestion,null,String(change));
  }
});
test('verified recent help can advance one request by up to five minutes, never ahead of an older tie', () => {
  const old = { id:task.id, queuedAt:at(-6) };
  const helper = { id:'sample-0000000000000002', queuedAt:at(-2), verifiedHelpAt:at(-30) };
  assert.equal(nextRequest([old, helper],now).next,helper.id);
  for (const patch of [{queuedAt:at(-1)},{queuedAt:at(0)},{verifiedHelpAt:at(1)},{verifiedHelpAt:at(-10080)}]) {
    assert.equal(nextRequest([old,{...helper,...patch}],now).next,old.id);
  }
  assert.equal(nextRequest([],now).next,null);
  assert.throws(()=>nextRequest([old,old],now));
});

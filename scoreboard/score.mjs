#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const weights = { builder:40, verifier:30, scout:20, integrator:10 };
const roles = Object.keys(weights);
const alias = /^player-[a-f0-9]{8}$/;
const check = (v,reason) => { if (!v) throw new Error(reason); };

export function calculate(awards) {
  check(Array.isArray(awards), 'Expected an array of reviewed awards');
  const ids = new Set(), players = new Map();
  let minutes = 0, points = 0;
  for (const award of awards) {
    const keys = ['id','minutes',...roles];
    check(award && Object.keys(award).length === keys.length && keys.every(k=>Object.hasOwn(award,k)),
      'Use only the six public fields');
    check(typeof award.id === 'string' && /^award-[a-f0-9]{16}$/.test(award.id) && !ids.has(award.id),
      'Invalid or duplicate award');
    ids.add(award.id);
    check(Number.isSafeInteger(award.minutes) && award.minutes > 0 && award.minutes <= 1440,
      'Supply 1–1440 verified whole minutes');
    check(roles.every(k=>typeof award[k]==='string' && alias.test(award[k])), 'Use opaque player aliases');
    check(award.builder !== award.verifier, 'The builder cannot verify its own award');
    minutes += award.minutes;
    const pool = Math.min(award.minutes,120);
    points += pool;
    const shares = roles.map(k => ({
      role:k, value:Math.floor(pool*weights[k]/100), remainder:(pool*weights[k])%100
    })).sort((a,b)=>b.remainder-a.remainder);
    const left = pool-shares.reduce((n,s)=>n+s.value,0);
    for (let i=0;i<left;i++) shares[i].value++;
    for (const {role,value} of shares) {
      const id = award[role];
      if (!players.has(id)) players.set(id,{alias:id,points:0,rounds:0});
      players.get(id).points += value;
    }
    for (const id of new Set(roles.map(k=>award[k]))) players.get(id).rounds++;
  }
  return { rounds:ids.size, minutes, points, players:[...players.values()].sort((a,b)=>
    b.points-a.points || a.alias.localeCompare(b.alias)) };
}

export function render(s) {
  const lines = [
    '# Team scoreboard', '',
    '**' + s.minutes + ' verified compute minutes saved** · ' + s.rounds + ' rounds · ' + s.points + ' shared points','',
    'Points are for recognition only. They cannot be sold, transferred, redeemed or used to buy model time.', ''
  ];
  if (!s.players.length) lines.push('No verified rounds yet. The worked example is excluded from the standings.');
  else {
    lines.push('| Player | Points | Rounds |','|---|---:|---:|');
    for (const p of s.players) lines.push('| ' + p.alias + ' | ' + p.points + ' | ' + p.rounds + ' |');
  }
  lines.push('', '[How to participate](./rules.md) · [Approved awards](./awards.json) · [Machine-readable standings](./standings.json)', '');
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const here = file => new URL(file,import.meta.url);
  const read = file => readFileSync(here(file),'utf8').replace(/^\uFEFF/,'').replaceAll('\r\n','\n');
  const result = calculate(JSON.parse(read('awards.json')));
  for (const [file,body] of [['standings.json',JSON.stringify(result,null,2)+'\n'],['README.md',render(result)]]) {
    if (process.argv.includes('--check')) check(read(file)===body, 'Regenerate ' + file);
    else writeFileSync(here(file),body);
  }
}

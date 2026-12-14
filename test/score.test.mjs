import test from 'node:test';
import assert from 'node:assert/strict';
import { calculate,render } from '../scoreboard/score.mjs';

const round = {id:'award-aaaaaaaaaaaa0001',minutes:60,builder:'player-aaaaaaaa',verifier:'player-bbbbbbbb',
  scout:'player-cccccccc',integrator:'player-dddddddd'};

test('a verified hour creates 60 points and no demo players appear by default',()=>{
  assert.deepEqual(calculate([round]).players.map(p=>p.points),[24,18,12,6]);
  assert.match(render(calculate([])),/No verified rounds/);
});
test('rounding, capping and multiple roles never create extra points',()=>{
  for (let minutes=1;minutes<=1440;minutes++) {
    const result=calculate([{...round,minutes,scout:round.builder}]);
    assert.equal(result.players.reduce((n,p)=>p.points+n,0),Math.min(minutes,120));
    assert.equal(result.players.length,3);
    assert.ok(result.players.every(p=>p.rounds===1));
  }
});
test('reject duplicate award IDs, extra information, partial minutes and self-approval',()=>{
  assert.throws(()=>calculate([round,round]));
  for (const extra of [{url:'private'}, {builder:'a name'}, {minutes:1.5}, {verifier:round.builder}])
    assert.throws(()=>calculate([{...round,...extra}]));
});

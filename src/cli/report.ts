import { describeShiftState, readShiftState } from '../shift/supervisor.js';

const state = readShiftState();
console.log(describeShiftState(state));
if (state !== null) {
  console.log(`log: runs/${state.shiftId}/log.md`);
}

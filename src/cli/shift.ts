import { describeShiftState, runShiftSupervisor } from '../shift/supervisor.js';

const state = await runShiftSupervisor();
console.log(describeShiftState(state));

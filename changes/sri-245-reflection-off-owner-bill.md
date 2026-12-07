- **The end-of-run reflection is no longer a model turn the owner pays for (SRI-245).**
  A run that earned a reflection (it bought a service, a tool failed, it took
  eight or more turns, or it ended waiting on the owner) used to be asked one
  more question before finishing, to file `request_service` ideas for
  CrowdCode's directory. That call was billed to the owner's agent: on the
  harness benchmark it fired on 32 of 65 runs and added 5–6% of their cost.
  Such a run now finishes on its answer.
  - `REFLECTION_NUDGE` is gone. The completion gate records why the run
    qualified (`EconomyTools.reflectionDue()`), and a hosted run reports it on
    `run.finished` as `reflection: { trigger }`. CrowdCode's gateway then
    reflects on the run from its own records and pays for that call itself.
  - A CLI run is not asked at all.
  - Unchanged: a run that ended short of its task is still asked once
    (`SHORT_RUN_NUDGE`), as is a run that says something is unavailable
    without searching (`CAPABILITY_CHECK_NUDGE`), and a run CrowdCode ends
    still files in its last turn (`WRAP_UP_REQUEST`).

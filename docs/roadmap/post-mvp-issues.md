# Post-MVP Work Index

Use this page to find the relevant design or decision. GitHub owns task
status and ordering. Select an explicitly authorized open Issue and check
the current implementation before acting.

## Exam 2.0

Read the [proposed specification](../design/exam-2.md) for behavior and [#1151](https://github.com/jnhu76/exam/issues/1151)
for coordination. [#1118](https://github.com/jnhu76/exam/issues/1118) owns the existing time and async work sequence.

| Question | Design | Focused verification or change |
| --- | --- | --- |
| Who may edit across tabs and devices? | [#1152](https://github.com/jnhu76/exam/issues/1152) | [#1174](https://github.com/jnhu76/exam/issues/1174) · R04, stale device UI |
| What survives network loss or a crash? | [#1153](https://github.com/jnhu76/exam/issues/1153) | [#1172](https://github.com/jnhu76/exam/issues/1172) · R01–R03, bounded scheduling and safe retry |
| Which edits count at submission? | [#1154](https://github.com/jnhu76/exam/issues/1154) | [#1173](https://github.com/jnhu76/exam/issues/1173) · R05–R06, deadline and manual submit |
| How does a candidate leave an unknown result? | [#1154](https://github.com/jnhu76/exam/issues/1154) | [#1175](https://github.com/jnhu76/exam/issues/1175) · R07–R08, recovery assumptions |
| How do we diagnose failures and capacity? | [#1155](https://github.com/jnhu76/exam/issues/1155) | [#1176](https://github.com/jnhu76/exam/issues/1176) · connection loss, [#1178](https://github.com/jnhu76/exam/issues/1178) · burst arrival |
| How do grading and identity vary? | [#1156](https://github.com/jnhu76/exam/issues/1156), [#1157](https://github.com/jnhu76/exam/issues/1157), [#1158](https://github.com/jnhu76/exam/issues/1158) | [#1177](https://github.com/jnhu76/exam/issues/1177) · topology and admission coverage |
| Which capabilities are optional? | [#1159](https://github.com/jnhu76/exam/issues/1159), [#1160](https://github.com/jnhu76/exam/issues/1160), [#1161](https://github.com/jnhu76/exam/issues/1161) | Content, attachments and desktop lifecycle |
| How do we prove exclusion and compatibility? | [#1162](https://github.com/jnhu76/exam/issues/1162), [#1163](https://github.com/jnhu76/exam/issues/1163) | [#1179](https://github.com/jnhu76/exam/issues/1179) · evidence integrity |
| Which findings still need disposition? | [#1171](https://github.com/jnhu76/exam/issues/1171) | Owner decisions and independent prototype evidence |

## Related decision boundaries

- [#813](https://github.com/jnhu76/exam/issues/813), [#827](https://github.com/jnhu76/exam/issues/827) and [#828](https://github.com/jnhu76/exam/issues/828) cover distinct browser and host durability risks.
- [#678](https://github.com/jnhu76/exam/issues/678) owns deployment composition. [#293](https://github.com/jnhu76/exam/issues/293) and [#295](https://github.com/jnhu76/exam/issues/295) gate controlled exams and managed desktop adoption. Device binding, secondary identity and monitoring remain separate ([#315](https://github.com/jnhu76/exam/issues/315), [#316](https://github.com/jnhu76/exam/issues/316), [#317](https://github.com/jnhu76/exam/issues/317)).
- [#309](https://github.com/jnhu76/exam/issues/309), [#310](https://github.com/jnhu76/exam/issues/310), [#311](https://github.com/jnhu76/exam/issues/311) and [#313](https://github.com/jnhu76/exam/issues/313) cover service access, webhooks, tenancy and roles. No platform expansion follows from the redesign.
- [#800](https://github.com/jnhu76/exam/issues/800), [#872](https://github.com/jnhu76/exam/issues/872) and [#919](https://github.com/jnhu76/exam/issues/919) cover evidence and privacy. [#1017](https://github.com/jnhu76/exam/issues/1017), [#1022](https://github.com/jnhu76/exam/issues/1022) and [#1023](https://github.com/jnhu76/exam/issues/1023) cover measurement before infrastructure or transaction changes.

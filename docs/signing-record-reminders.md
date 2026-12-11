# Broker 签字记录提醒与扫描件人工确认

入口：Broker 模式 → File intake & accuracy check →「签字提醒／扫描件人工核对」。
这是基于脱敏格式说明的新独立计数提醒，不是已退役的证书日期诊断。未读取、复制或测试任何实际客户 PDF。

`signingRecordReminder` 只读当前 Document 的已保存嵌入文字页：文件 SHA 与当前 SHA 相等、非 stale、每页 embedded_pdf_text/COMPLETE 才继续。只支持给定的 Document ID / Document Code、Signer Details / Information 格式；不调用 OCR 或后台新路由。它检查文件内 ID 一致、按 Signer Code 去重，只有显示实际 Signed At 且 Sign Type 为 Signature 才计数。View History、Initial、COMPLETED 和 Customer Name 不能增加人数。未知结构、缺字段、代码冲突、缺实际时间、扫描/改变的来源都显示人工复核，不判定未签字。

Signed At 仅用于判断记录是否具有实际显示时间，不解析时区、不产生日期、不写回日期字段。显示的签署人姓名完全不用于匹配或判断，不比较笔迹、签名、身份或真实性。提醒是普通保存页缓存的观察，不是新的服务端原件验证/可信证据；没有可用的当前缓存就人工看原件。

观察人数与应签人数分开。Broker 自己核对当前申请后选择人数并勾选确认；默认未知/未勾选，不从联合姓名、Case 名字或自由文字猜名单。数字相符只说明记录数相符，不说明哪些人已签或身份相符。各文件独立，绝不合并不同文件。人数选择仅当前界面会话使用，换案、换文件、记录变化、刷新均需重新选择，不保存成业务证据或审批。

扫描件继续使用顶部现有「Signed application verified」人工操作：先选当前原件、打开逐格核对，确认后才主动勾选。它不是跳过 STOP 的新 override。原有服务端 saveSignedCase 重新核对当前文件/section/实际字节 SHA，在事务中保存人工确认及审计；本轮 UI 的审计 details 标记 `verificationMethod: BROKER_MANUAL`。文件替换原有逻辑会撤销确认，不能自动转移到新文件。没有引入新角色或放宽现有本地权限；Broker UI 模式不是新增认证体系。

没有自动设置 signed、匹配人名、提取完成日、写入 activeParsedSources、改变 Ready/Keyed 或改写现有日期/其他 STOP。实际日期仍须通过原有人工证据路径核对，不从记录数或格内有字推断。提醒也不是签字格自动检测。

验证：`tests/signing-record-reminder.test.mjs` 检查独立2条/1条、重复、Initial、View History、ID不符、独立文件、扫描/未知/换源、缺实际时间和既有日期函数；`tests/signing-record-reminder.browser.mjs` 在全新合成存储启动完整 Broker 前端，正常嵌入文字 PDF 经现有 Node adapter 读页，界面检查应签人数、1/2及2/2、合成图像扫描件人工确认/审计、替换后不继承。没有正式 Windows 桌面验收、客户材料、OCR安装或商业格式泛化验收。

## SIGN-R01–05 follow-through

- 现有计数、去重、Initial/View History/联合姓名、1/2与2/2、不同文件和来源变化检查沿用原证据；本轮发现并修复一个普通缺字段遗漏：空 Signer Code 后的 Signer Name 标签不能算代码。仅要求代码与其后标签边界清楚，不比较姓名。
- 人工确认 A→撤销→B→撤销→A、保存重开及同名同字节的新 Document 替换均通过真实仓库生命周期验证。原文件重开保留原确认时间，替换不会继承；不把重开称为新的人工复核。
- 应签人数是界面会话的提醒参数，不是持久必签名单或签署证据。人数变化清除此提醒的勾选；不会追溯证明/自动撤销旧人工事实，更不能证明满足一个新名单。需要时仍须重新看原件；本轮不新增持久名单、计数门槛或版本协议。
- 观察数高于应签数、零条或无可读记录，均不表示已完成。实际组件测试覆盖3/2、0/2、未知、人数更改、A/B重挂载、同名新文件与刷新默认未知，且不请求业务保存接口。
- 正常 BDZIP 导入按既有契约保留 Broker 的来源及原确认时间，新案为 in_review，没有新增本地 SIGNED_VERIFIED 审计；现有确认不应伪称刚在本机复核。导入案头部新增历史来源说明，实际完整 Broker 前端已验证；不清除或重写原确认。此为同一隔离测试库的支持路径，不代表跨版本/跨电脑验收。
- 人工确认不产生实际日期。重新确认后，同日日期证据仍阻止普通 Ready/Keyed 写入；另一个既有 Used OPCF43 STOP 也继续阻止。缺日期仍未核实，不用人工检查时间充当实际签署日。没有新权限、自动升级或绕过入口。

新增 `tests/signing-manual-review.test.mjs`（真实服务/临时库及 BDZIP）、`tests/signing-record-missing.test.mjs`（普通缺代码/零记录）、`tests/signing-advisory-review.browser.mjs`（实际只读组件的新增交互）及 `tests/signing-import-history.browser.mjs`（完整导入案 UI）。原先完整7项浏览器场景没有为计数重跑。真实客户 PDF、证书真实性、笔迹/姓名比较、OCR与正式桌面仍不在范围内。

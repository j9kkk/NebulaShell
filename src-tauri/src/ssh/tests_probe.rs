// 原 ssh.rs 尾部内联单测(session_kind_tests):按职责拆为夹具 + 三组用例,每个文件 ≤600 行。

pub(crate) mod fixtures;
mod kind_tests;
mod probe_tests;
mod quota_tests;
mod reclaim_tests;

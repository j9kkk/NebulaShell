//! `sftp:*` 高频 IPC 的强类型请求结构体定义（保持既有缺省/`null`/宽松回退与混合数组兼容）。
use super::super::{
    de_bool_default, de_opt_string, de_opt_u64, de_string_default, de_string_vec_default,
};
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpSessionRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpListRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpStatMetaRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_vec_default")]
    pub(super) paths: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpPathRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpRemoveRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) path: String,
    #[serde(default, deserialize_with = "de_bool_default")]
    pub(super) is_dir: bool,
    #[serde(default, deserialize_with = "de_bool_default")]
    pub(super) recursive: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpRenameRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) from: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) to: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpChmodRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) path: String,
    #[serde(default, deserialize_with = "de_opt_u64")]
    pub(super) mode: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpUploadRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) local_path: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) remote_dir: String,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) remote_name: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) conflict_policy: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) task_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpDownloadRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) remote_path: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) local_path: String,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) conflict_policy: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) task_id: Option<String>,
    #[serde(default, deserialize_with = "de_bool_default")]
    pub(super) resumable: bool,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) checkpoint_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpOpenRemoteRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) remote_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpReadTextRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) remote_path: String,
    #[serde(default, deserialize_with = "de_opt_u64")]
    pub(super) max_bytes: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpWriteTextRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) session_id: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) remote_path: String,
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) content: String,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) expected_sha256: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) eol: Option<String>,
    #[serde(default, deserialize_with = "de_bool_default")]
    pub(super) force: bool,
    #[serde(default, deserialize_with = "de_bool_default")]
    pub(super) allow_in_place: bool,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub(super) save_as_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpCancelRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) task_id: String,
    #[serde(default, deserialize_with = "de_bool_default")]
    pub(super) keep_part: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SftpDiscardCheckpointRequest {
    #[serde(default, deserialize_with = "de_string_default")]
    pub(super) checkpoint_id: String,
}

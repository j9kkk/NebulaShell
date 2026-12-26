// SFTP 书签 CRUD:按 hostId 共享,数组顺序即显示顺序。
use super::Store;
use serde_json::{json, Value};

impl Store {
    // ===== 文件分屏书签:{ hostId, path, name?, at },按 hostId 共享,数组顺序即显示顺序 =====

    /// 书签数组;字段被写坏(非数组)时重置为空数组,而不是 panic。
    fn bookmarks_mut(data: &mut Value) -> &mut Vec<Value> {
        if !data["bookmarks"].is_array() {
            data["bookmarks"] = json!([]);
        }
        match data["bookmarks"].as_array_mut() {
            Some(list) => list,
            None => unreachable!("bookmarks was just reset to an array"),
        }
    }

    fn same_bookmark(b: &Value, host_id: &str, path: &str) -> bool {
        b["hostId"].as_str() == Some(host_id) && b["path"].as_str() == Some(path)
    }

    /// 返回当前已保存的书签列表原样 JSON（供 `bookmarks:list` 使用）。
    pub fn list_bookmarks(&self) -> Value {
        let data = self.data.lock().unwrap_or_else(|e| e.into_inner());
        data["bookmarks"].clone()
    }

    /// 收藏目录;已收藏则不重复。返回是否新增;事务式先写盘成功再发布到内存。
    pub fn add_bookmark(&self, host_id: &str, path: &str) -> Result<bool, String> {
        if host_id.is_empty() || !path.starts_with('/') {
            return Ok(false);
        }
        self.commit(|data| {
            let list = Self::bookmarks_mut(data);
            let exists = list.iter().any(|b| Self::same_bookmark(b, host_id, path));
            if !exists {
                list.push(json!({ "hostId": host_id, "path": path, "at": chrono::Utc::now().timestamp_millis() }));
            }
            Ok((!exists, !exists))
        })
    }

    /// 取消收藏。返回是否删除了;事务式先写盘成功再发布到内存。
    pub fn remove_bookmark(&self, host_id: &str, path: &str) -> Result<bool, String> {
        self.commit(|data| {
            let list = Self::bookmarks_mut(data);
            let before = list.len();
            list.retain(|b| !Self::same_bookmark(b, host_id, path));
            let removed = list.len() != before;
            Ok((removed, removed))
        })
    }

    /// 设置书签别名(去首尾空白,最长 64 字符);空串清除别名。返回是否找到该书签;事务式先写盘成功再发布到内存。
    pub fn update_bookmark(&self, host_id: &str, path: &str, name: &str) -> Result<bool, String> {
        self.commit(|data| {
            let list = Self::bookmarks_mut(data);
            let found = match list
                .iter_mut()
                .find(|b| Self::same_bookmark(b, host_id, path))
            {
                Some(b) => {
                    let name: String = name.trim().chars().take(64).collect();
                    match b.as_object_mut() {
                        Some(obj) if name.is_empty() => {
                            obj.remove("name");
                        }
                        Some(obj) => {
                            obj.insert("name".into(), json!(name));
                        }
                        None => {}
                    }
                    true
                }
                None => false,
            };
            Ok((found, found))
        })
    }

    /// 按 paths 的顺序重排某主机的书签。只动该主机的条目:它们依次填回自己原来占的
    /// 位置,其他主机的条目位置不变;paths 里没有的书签保持原相对顺序排在后面。
    /// 事务式先写盘成功再发布到内存。
    pub fn reorder_bookmarks(&self, host_id: &str, paths: &[String]) -> Result<(), String> {
        self.commit(|data| {
            let list = Self::bookmarks_mut(data);
            let slots: Vec<usize> = list
                .iter()
                .enumerate()
                .filter(|(_, b)| b["hostId"].as_str() == Some(host_id))
                .map(|(i, _)| i)
                .collect();
            let mut mine: Vec<Value> = slots.iter().map(|&i| list[i].clone()).collect();
            // 稳定排序:不在 paths 里的条目同为 usize::MAX,保持原相对顺序
            mine.sort_by_key(|b| {
                paths
                    .iter()
                    .position(|p| b["path"].as_str() == Some(p.as_str()))
                    .unwrap_or(usize::MAX)
            });
            for (slot, b) in slots.into_iter().zip(mine) {
                list[slot] = b;
            }
            Ok(((), true))
        })
    }
}

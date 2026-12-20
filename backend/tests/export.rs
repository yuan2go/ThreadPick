use serde_json::{json, Value};
use threadpick::Conversation;
fn sample() -> Value {
    serde_json::from_str(include_str!("../../frontend/sample.json")).unwrap()
}
fn load(v: &Value) -> Result<Conversation, &'static str> {
    Conversation::parse("demo-thread-01", &serde_json::to_vec(v).unwrap(), false)
}
#[test]
fn branch_is_separate() {
    let c = load(&sample()).unwrap();
    let preview = c.preview();
    assert_eq!(preview["users"], 1);
    assert_eq!(preview["assistants"], 1);
    assert_eq!(preview["other"], 1);
    assert_eq!(preview["warnings"], json!([]));
    let a = c.markdown(false);
    assert!(a.contains("10 cm") && !a.contains("拍一张照片"));
    assert!(a.contains("2024-01-01 08:00:00"));
    let b = c.markdown(true);
    assert!(b.contains("上接 M1") && b.find("10 cm") < b.find("拍一张照片"));
}
#[test]
fn exact_identity_required() {
    assert!(Conversation::parse(
        "another",
        include_bytes!("../../frontend/sample.json"),
        false
    )
    .is_err());
    let mut doc = sample();
    doc["conversation_id"] = json!("wrong");
    assert!(load(&doc).is_err());
}
#[test]
fn missing_and_cyclic_roots_are_not_guessed() {
    let mut s = sample();
    s["current_node"] = json!("missing");
    assert!(load(&s).is_err());
    s["current_node"] = json!("answer");
    s["mapping"]["question"]["parent"] = json!("answer");
    assert!(load(&s).is_err());
    s["mapping"]["question"]["parent"] = json!("absent");
    assert!(!load(&s).unwrap().preview()["warnings"]
        .as_array()
        .unwrap()
        .is_empty());
}
#[test]
fn hidden_messages_are_not_exported() {
    let mut s = sample();
    s["mapping"]["alternate"]["message"]["metadata"] =
        json!({"is_visually_hidden_from_conversation":true});
    s["mapping"]["root"]["message"] =
        json!({"author":{"role":"tool"},"content":{"parts":["internal-only"]}});
    let c = load(&s).unwrap();
    let md = c.markdown(true);
    assert_eq!(c.preview()["skipped"], 2);
    assert!(!md.contains("internal-only") && !md.contains("拍一张照片"));
}
#[test]
fn repeated_prompts_code_and_media_survive() {
    let mut s = sample();
    let mut q = s["mapping"]["question"].clone();
    q["parent"] = json!("answer");
    q["children"] = json!([]);
    q["message"]["metadata"] = json!({"attachments":[{"name":"photo.png"}]});
    s["mapping"]["again"] = q;
    s["current_node"] = json!("again");
    s["mapping"]["answer"]["message"]["content"]["parts"] = json!(["~~~rust\nfn main() {}\n~~~",{"asset_pointer":"file-service://demo","content_type":"image_asset_pointer"}]);
    let md = load(&s).unwrap().markdown(false);
    assert_eq!(md.matches("怎样记录").count(), 2);
    assert!(
        md.contains("photo.png")
            && md.contains("~~~rust\nfn main() {}\n~~~")
            && md.contains("媒体引用")
    );
}
#[test]
fn broken_json_and_empty_messages() {
    assert!(Conversation::parse("broken", b"{", false).is_err());
    let mut s = sample();
    s["mapping"]["answer"]["message"]["content"]["parts"] = json!([]);
    let c = Conversation::parse("demo-thread-01", &serde_json::to_vec(&s).unwrap(), true).unwrap();
    assert_eq!(c.preview()["warnings"].as_array().unwrap().len(), 2);
}
#[test]
fn long_path_is_not_recursive() {
    let mut s = sample();
    let mut parent = String::from("answer");
    for i in 0..5000 {
        let k = format!("extra-{i}");
        s["mapping"][&k] = json!({"parent":parent,"message":{"author":{"role":"assistant"},"content":{"parts":["ok"]}}});
        parent = k;
    }
    s["current_node"] = json!(parent);
    assert_eq!(load(&s).unwrap().preview()["assistants"], 5001);
}

#[test]
fn reference_uses_message_identity_and_current_branch_only() {
    let mut doc = sample();
    doc["mapping"]["answer"]["message"]["id"] = json!("message-a");
    let reference = load(&doc).unwrap().reference();
    let rows = reference["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["mid"], "question");
    assert_eq!(rows[1]["mid"], "message-a");
    assert_eq!(rows[1]["role"], "assistant");
    assert!(rows[1]["text"].as_str().unwrap().contains("10 cm"));
    assert_eq!(reference["issues"], 0);
    doc["mapping"]["question"]["children"] = json!(["alternate"]);
    doc["mapping"]["question"]["message"]["id"] = json!("message-a");
    assert_eq!(load(&doc).unwrap().reference()["issues"], 2);
}

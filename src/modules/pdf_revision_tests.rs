//! Save-revision tests exclusively use new temp directories, never production data.
use super::*;
use lopdf::{dictionary, Document, Object, Stream};
struct Temp(std::path::PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn setup() -> (Temp, Vec<PdfDoc>, Vec<u8>) {
    let dir = Temp(std::env::temp_dir().join(format!(
            "platform-pdf-revision-{}-{:?}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            std::thread::current().id()
        )));
    std::fs::create_dir_all(&dir.0).unwrap();
    let mut doc = Document::with_version("1.7");
    let pages = doc.new_object_id();
    let content = doc.add_object(Stream::new(dictionary! {}, b"q Q".to_vec()));
    let page=doc.add_object(dictionary!{"Type"=>"Page","Parent"=>pages,"Contents"=>content,"MediaBox"=>vec![0.into(),0.into(),600.into(),840.into()],"Resources"=>dictionary!{}});
    doc.objects.insert(
        pages,
        Object::Dictionary(
            dictionary! {"Type"=>"Pages","Kids"=>vec![Object::Reference(page)],"Count"=>1},
        ),
    );
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
    doc.trailer.set("Root", catalog);
    let mut raw = vec![];
    doc.save_to(&mut raw).unwrap();
    std::fs::write(dir.0.join("fixture.pdf"), &raw).unwrap();
    std::fs::write(
        dir.0.join("fixture.annots.json"),
        "{\"annots\":[],\"fileDrop\":[]}",
    )
    .unwrap();
    let list = vec![PdfDoc {
        id: "fixture".into(),
        name: "test".into(),
        kind: "pdf".into(),
        pdf_name: "test.pdf".into(),
        size: raw.len() as u64,
        current: 1,
        versions: vec![PdfVersion {
            v: 1,
            file: "fixture.pdf".into(),
            size: raw.len() as u64,
            ..Default::default()
        }],
        ..Default::default()
    }];
    std::fs::write(
        dir.0.join("index.json"),
        serde_json::to_string(&list).unwrap(),
    )
    .unwrap();
    (dir, list, raw)
}
fn request(base: u32, id: &str) -> SaveRevision {
    SaveRevision {
        base_version: base,
        request_id: id.into(),
        annots: json!([{"id":"a","page":1,"rects":[{"x":0.1,"y":0.2,"w":0.2,"h":0.05}],"note":"保存的批注"}]),
        file_drop: vec![],
        operator: String::new(),
        role: String::new(),
        docx_edits: Value::Null,
        docx_ins: Value::Null,
    }
}
#[test]
fn automatic_ai_v2_is_created_once_and_current_save_survives_reload() {
    let (dir, mut list, raw) = setup();
    let first = ensure_ai_version_in(&dir.0, &mut list, "fixture").unwrap();
    assert_eq!(first["current"], 2);
    assert_eq!(list[0].versions.len(), 2);
    let again = ensure_ai_version_in(&dir.0, &mut list, "fixture").unwrap();
    assert_eq!(again["created"], false);
    assert_eq!(list[0].versions.len(), 2);
    let original_side = std::fs::read(dir.0.join("fixture.annots.json")).unwrap();
    saved_current_in(&dir.0, &mut list, "fixture", &request(2, "ai-one")).unwrap();
    let mut q = request(2, "ai-two");
    q.annots.as_array_mut().unwrap().push(
        json!({"id":"b","page":1,"rects":[{"x":0.2,"y":0.2,"w":0.1,"h":0.1}],"note":"second AI"}),
    );
    saved_current_in(&dir.0, &mut list, "fixture", &q).unwrap();
    let mut reloaded: Vec<PdfDoc> =
        serde_json::from_slice(&std::fs::read(dir.0.join("index.json")).unwrap()).unwrap();
    ensure_ai_version_in(&dir.0, &mut reloaded, "fixture").unwrap();
    assert_eq!(reloaded[0].current, 2);
    assert_eq!(reloaded[0].versions.len(), 2);
    let annotations: Value =
        serde_json::from_slice(&std::fs::read(dir.0.join("fixture.v2.annots.json")).unwrap())
            .unwrap();
    assert_eq!(annotations["annots"].as_array().unwrap().len(), 2);
    assert_eq!(
        std::fs::read(dir.0.join("fixture.annots.json")).unwrap(),
        original_side
    );
    assert_eq!(std::fs::read(dir.0.join("fixture.pdf")).unwrap(), raw);
}
#[test]
fn current_save_keeps_version_and_bytes_and_is_idempotent() {
    let (dir, mut list, raw) = setup();
    let q = request(1, "current-first");
    let out = saved_current_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(out["current"], 1);
    assert_eq!(list[0].versions.len(), 1);
    assert_eq!(std::fs::read(dir.0.join("fixture.pdf")).unwrap(), raw);
    assert!(!dir.0.join("fixture.v2.pdf").exists());
    saved_current_in(&dir.0, &mut list, "fixture", &q).unwrap();
    let mut next = request(1, "current-next");
    next.annots[0]["note"] = json!("new");
    saved_current_in(&dir.0, &mut list, "fixture", &next).unwrap();
    assert!(saved_current_in(&dir.0, &mut list, "fixture", &q).is_err());
    assert_eq!(list[0].current, 1);
    let revision = request(1, "new-after-current");
    saved_revision_in(&dir.0, &mut list, "fixture", &revision).unwrap();
    assert_eq!(list[0].current, 2);
    let old = std::fs::read(dir.0.join("fixture.annots.json")).unwrap();
    let q = request(2, "save-v2");
    saved_current_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(list[0].current, 2);
    assert_eq!(list[0].versions.len(), 2);
    assert_eq!(
        std::fs::read(dir.0.join("fixture.annots.json")).unwrap(),
        old
    );
    assert!(saved_current_in(&dir.0, &mut list, "fixture", &request(1, "stale-current")).is_err());
}
#[test]
fn current_save_rejects_invalid_annotations_without_mutation() {
    let (dir, mut list, _) = setup();
    let before = std::fs::read(dir.0.join("fixture.annots.json")).unwrap();
    let mut q = request(1, "invalid-current");
    q.annots[0]["page"] = json!(99);
    assert!(saved_current_in(&dir.0, &mut list, "fixture", &q).is_err());
    assert_eq!(
        std::fs::read(dir.0.join("fixture.annots.json")).unwrap(),
        before
    );
}
#[test]
fn explicit_save_appends_version_and_leaves_previous_unchanged() {
    let (dir, mut list, raw) = setup();
    let before = std::fs::read(dir.0.join("fixture.annots.json")).unwrap();
    let out = saved_revision_in(&dir.0, &mut list, "fixture", &request(1, "first")).unwrap();
    assert_eq!(out["current"], 2);
    assert_eq!(list[0].current, 2);
    assert_eq!(list[0].versions.len(), 2);
    assert_eq!(std::fs::read(dir.0.join("fixture.pdf")).unwrap(), raw);
    assert_eq!(std::fs::read(dir.0.join("fixture.v2.pdf")).unwrap(), raw);
    assert_eq!(
        std::fs::read(dir.0.join("fixture.annots.json")).unwrap(),
        before
    );
    let persisted: Vec<PdfDoc> =
        serde_json::from_slice(&std::fs::read(dir.0.join("index.json")).unwrap()).unwrap();
    assert_eq!(persisted[0].current, 2);
}
#[test]
fn every_new_click_creates_revision_even_without_changes() {
    let (dir, mut list, _) = setup();
    saved_revision_in(&dir.0, &mut list, "fixture", &request(1, "first")).unwrap();
    saved_revision_in(&dir.0, &mut list, "fixture", &request(2, "second")).unwrap();
    assert_eq!(list[0].current, 3);
    assert_eq!(list[0].versions.len(), 3);
}
#[test]
fn same_request_retry_survives_reload_and_is_idempotent() {
    let (dir, mut list, _) = setup();
    let q = request(1, "first");
    saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    let mut list =
        serde_json::from_slice(&std::fs::read(dir.0.join("index.json")).unwrap()).unwrap();
    let out = saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(out["reused"], true);
    assert_eq!(out["current"], 2);
    assert_eq!(list[0].versions.len(), 2);
    let mut bad = request(1, "first");
    bad.annots[0]["note"] = json!("changed");
    assert!(saved_revision_in(&dir.0, &mut list, "fixture", &bad).is_err());
}
#[test]
fn stale_version_pending_and_invalid_regions_never_append() {
    let (dir, mut list, _) = setup();
    assert!(saved_revision_in(&dir.0, &mut list, "fixture", &request(2, "stale")).is_err());
    let mut bad = request(1, "bad");
    bad.annots[0]["rects"][0]["w"] = json!(2);
    assert!(saved_revision_in(&dir.0, &mut list, "fixture", &bad).is_err());
    list[0].pending = Some(PdfVersion::default());
    assert!(saved_revision_in(&dir.0, &mut list, "fixture", &request(1, "pending")).is_err());
    assert_eq!(list[0].versions.len(), 1);
    assert!(!dir.0.join("fixture.v2.pdf").exists());
}
#[test]
fn complete_interrupted_files_resume_only_same_request() {
    let (dir, mut list, raw) = setup();
    let q = request(1, "resume");
    std::fs::write(dir.0.join("fixture.v2.pdf"), &raw).unwrap();
    std::fs::write(
        dir.0.join("fixture.v2.annots.json"),
        json!({"annots":q.annots,"fileDrop":q.file_drop,"baseVersion":1,"saveRequestId":"resume"})
            .to_string(),
    )
    .unwrap();
    assert!(saved_revision_in(&dir.0, &mut list, "fixture", &request(1, "other")).is_err());
    let out = saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(out["current"], 2);
    assert_eq!(list[0].versions.len(), 2);
}
#[test]
fn partial_interrupted_file_is_never_overwritten() {
    let (dir, mut list, _) = setup();
    std::fs::write(dir.0.join("fixture.v2.pdf"), b"partial").unwrap();
    assert!(saved_revision_in(&dir.0, &mut list, "fixture", &request(1, "retry")).is_err());
    assert_eq!(list[0].current, 1);
    assert_eq!(
        std::fs::read(dir.0.join("fixture.v2.pdf")).unwrap(),
        b"partial"
    );
}
#[test]
fn retry_old_request_does_not_move_current_back() {
    let (dir, mut list, _) = setup();
    let q = request(1, "first");
    saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    saved_revision_in(&dir.0, &mut list, "fixture", &request(2, "second")).unwrap();
    let out = saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(out["current"], 2);
    assert_eq!(out["latestCurrent"], 3);
    assert_eq!(list[0].current, 3);
    assert_eq!(list[0].versions.len(), 3);
}
#[test]
fn deleting_all_sidecar_annotations_saves_new_empty_revision() {
    let (dir, mut list, _) = setup();
    saved_revision_in(&dir.0, &mut list, "fixture", &request(1, "note")).unwrap();
    let old = std::fs::read(dir.0.join("fixture.v2.annots.json")).unwrap();
    let q = SaveRevision {
        base_version: 2,
        request_id: "delete-all".into(),
        annots: json!([]),
        file_drop: vec![],
        operator: String::new(),
        role: String::new(),
        docx_edits: Value::Null,
        docx_ins: Value::Null,
    };
    saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(list[0].current, 3);
    assert_eq!(
        std::fs::read(dir.0.join("fixture.v2.annots.json")).unwrap(),
        old
    );
    let latest: Value =
        serde_json::from_slice(&std::fs::read(dir.0.join("fixture.v3.annots.json")).unwrap())
            .unwrap();
    assert!(latest["annots"].as_array().unwrap().is_empty());
    let result = build_annotated_bytes(
        "fixture",
        &std::fs::read(dir.0.join("fixture.v3.pdf")).unwrap(),
        &[],
        &[],
    )
    .unwrap();
    assert!(result.starts_with(b"%PDF-"));
}
#[test]
fn native_deletion_snapshot_saves_and_exports_without_new_annotations() {
    let (dir, mut list, raw) = setup();
    let mut doc = Document::load_mem(&raw).unwrap();
    let p = doc.get_pages()[&1];
    let native = doc.add_object(
        dictionary! {"Type"=>"Annot","Subtype"=>"Text","Rect"=>pdf_nums(&[40.0,50.0,60.0,70.0])},
    );
    doc.get_dictionary_mut(p)
        .unwrap()
        .set("Annots", vec![Object::Reference(native)]);
    let mut original = vec![];
    doc.save_to(&mut original).unwrap();
    std::fs::write(dir.0.join("fixture.pdf"), &original).unwrap();
    let q = SaveRevision {
        base_version: 1,
        request_id: "delete-native".into(),
        annots: json!([]),
        file_drop: vec!["1|Text|40.0,50.0,60.0,70.0".into()],
        operator: String::new(),
        role: String::new(),
        docx_edits: Value::Null,
        docx_ins: Value::Null,
    };
    saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(list[0].current, 2);
    assert_eq!(std::fs::read(dir.0.join("fixture.pdf")).unwrap(), original);
    let side: Value =
        serde_json::from_slice(&std::fs::read(dir.0.join("fixture.v2.annots.json")).unwrap())
            .unwrap();
    assert_eq!(side["fileDrop"], json!(q.file_drop));
    let exported = build_annotated_bytes(
        "fixture",
        &std::fs::read(dir.0.join("fixture.v2.pdf")).unwrap(),
        &[],
        &q.file_drop,
    )
    .unwrap();
    let out = Document::load_mem(&exported).unwrap();
    assert!(out
        .get_dictionary(out.get_pages()[&1])
        .unwrap()
        .get(b"Annots")
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
}
#[test]
fn unsaved_edits_and_preview_export_do_not_modify_disk() {
    let (dir, list, raw) = setup();
    let before = std::fs::read(dir.0.join("index.json")).unwrap();
    let q = request(1, "preview");
    validate_revision(&q, &raw).unwrap();
    let a: Vec<ExpAnnot> = serde_json::from_value(q.annots).unwrap();
    let exported = build_annotated_bytes("fixture", &raw, &a, &[]).unwrap();
    assert!(!exported.is_empty());
    assert_eq!(std::fs::read(dir.0.join("index.json")).unwrap(), before);
    assert_eq!(list[0].current, 1);
    assert_eq!(
        std::fs::read_to_string(dir.0.join("fixture.annots.json")).unwrap(),
        "{\"annots\":[],\"fileDrop\":[]}"
    );
}

#[test]
fn word_remote_and_revision_preserve_original_and_sidecar() {
    let (dir, mut list, _) = setup();
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file("word/document.xml", options).unwrap();
    use std::io::Write;
    zip.write_all(b"<w:document xmlns:w='http://schemas.openxmlformats.org/wordprocessingml/2006/main'><w:body><w:p><w:r><w:t>original</w:t></w:r></w:p></w:body></w:document>").unwrap();
    let raw = zip.finish().unwrap().into_inner();
    assert_eq!(checked_document_kind(&raw).unwrap(), "docx");
    std::fs::write(dir.0.join("fixture.pdf"), &raw).unwrap();
    list[0].kind = "docx".into();
    list[0].size = raw.len() as u64;
    list[0].versions[0].size = raw.len() as u64;
    let q = SaveRevision {
        base_version: 1,
        request_id: "word-batch".into(),
        annots: json!([{"id":"ai","rid":1,"start":0,"end":4,"text":"review","author":"operator","at":"2026-12-18T16:22:33+08:00"}]),
        file_drop: vec![],
        operator: "operator".into(),
        role: "AI".into(),
        docx_edits: json!({"1":[[0,1,"time"]]}),
        docx_ins: json!({}),
    };
    let out = saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(out["current"], 2);
    assert_eq!(std::fs::read(dir.0.join("fixture.pdf")).unwrap(), raw);
    assert_eq!(std::fs::read(dir.0.join("fixture.v2.pdf")).unwrap(), raw);
    let side: Value =
        serde_json::from_slice(&std::fs::read(dir.0.join("fixture.v2.annots.json")).unwrap())
            .unwrap();
    assert_eq!(side["annots"], q.annots);
    assert_eq!(side["docxEdits"], q.docx_edits);
    let out = saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(out["reused"], true);
    assert_eq!(list[0].versions.len(), 2);
}
#[test]
fn revision_records_creator_role_and_created_time() {
    let (dir, mut list, _) = setup();
    let mut q = request(1, "meta-save");
    q.operator = "唐杨".into();
    q.role = "审核人".into();
    let out = saved_revision_in(&dir.0, &mut list, "fixture", &q).unwrap();
    assert_eq!(out["current"], 2);
    let v = &list[0].versions.last().unwrap();
    assert_eq!(v.operator, "唐杨");
    assert_eq!(v.role, "审核人");
    assert_eq!(v.created_at, v.at);
    assert_eq!(v.source, "local");
    assert!(!v.created_at.is_empty());
}

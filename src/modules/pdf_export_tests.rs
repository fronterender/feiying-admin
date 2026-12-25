//! Offline export checks: no production indexes, uploads or annotation files.
use super::*;
use lopdf::{dictionary, Document, Object, Stream};

fn fixture(rot: i64, inherited: bool) -> Vec<u8> {
    let mut d = Document::with_version("1.7");
    let root = d.new_object_id();
    let content = d.add_object(Stream::new(
        dictionary! {},
        b"0.24 0 0 -0.24 0 842 cm\n0 0 0 RG 1 w 100 100 500 300 re S\n".to_vec(),
    ));
    let mut page =
        dictionary! {"Type"=>"Page","Parent"=>root,"Contents"=>content,"Resources"=>dictionary!{}};
    if !inherited {
        page.set("Rotate", rot);
        page.set("MediaBox", pdf_nums(&[0.0, 0.0, 640.0, 900.0]));
        page.set("CropBox", pdf_nums(&[20.0, 30.0, 620.0, 870.0]));
    }
    let id = d.add_object(page);
    let mut pages = dictionary! {"Type"=>"Pages","Kids"=>vec![Object::Reference(id)],"Count"=>1};
    if inherited {
        pages.set("Rotate", rot);
        pages.set("MediaBox", pdf_nums(&[0.0, 0.0, 640.0, 900.0]));
        pages.set("CropBox", pdf_nums(&[20.0, 30.0, 620.0, 870.0]));
    }
    d.objects.insert(root, Object::Dictionary(pages));
    let catalog = d.add_object(dictionary! {"Type"=>"Catalog","Pages"=>root});
    d.trailer.set("Root", catalog);
    let mut b = vec![];
    d.save_to(&mut b).unwrap();
    b
}
fn sample() -> ExpAnnot {
    ExpAnnot {
        id: "annotation".into(),
        page: 1,
        rects: vec![
            ExpRect {
                x: 0.1,
                y: 0.2,
                w: 0.3,
                h: 0.05,
            },
            ExpRect {
                x: 0.1,
                y: 0.3,
                w: 0.2,
                h: 0.04,
            },
        ],
        note: "请核对联系人".into(),
        author: "测试审阅人".into(),
        ..Default::default()
    }
}
fn nums(o: &Object) -> Vec<f64> {
    o.as_array()
        .unwrap()
        .iter()
        .map(|n| n.as_float_f64().unwrap())
        .collect()
}
#[test]
fn rotation_inverse_matches_viewport_all_quarters() {
    for rotate in [0, 90, 180, 270] {
        let g = PageGeometry {
            bounds: (20.0, 30.0, 620.0, 870.0),
            rotate,
        };
        for (x, y) in [(0.0, 0.0), (1.0, 1.0), (0.1, 0.2), (0.4, 0.25)] {
            let (px, py) = g.point(x, y);
            let (u, v) = match rotate {
                90 => ((py - 30.0) / 840.0, (px - 20.0) / 600.0),
                180 => ((620.0 - px) / 600.0, (py - 30.0) / 840.0),
                270 => ((870.0 - py) / 840.0, (620.0 - px) / 600.0),
                _ => ((px - 20.0) / 600.0, (870.0 - py) / 840.0),
            };
            assert!((u - x).abs() < 1e-10);
            assert!((v - y).abs() < 1e-10);
        }
    }
}
#[test]
fn export_rotated_and_inherited_pages_preserves_annotations_and_geometry() {
    for rot in [0, 90, 180, 270, -90, 450] {
        for inherited in [false, true] {
            let raw = fixture(rot, inherited);
            let original = Document::load_mem(&raw).unwrap();
            let result = build_annotated_bytes("offline", &raw, &[sample()], &[]).unwrap();
            let out = Document::load_mem(&result).unwrap();
            let p = out.get_pages()[&1];
            assert_eq!(page_rotate(&out, p), rot);
            assert_eq!(page_box(&out, p), (20.0, 30.0, 620.0, 870.0));
            let annots = out
                .get_dictionary(p)
                .unwrap()
                .get(b"Annots")
                .unwrap()
                .as_array()
                .unwrap();
            assert_eq!(annots.len(), 1);
            let d = out
                .get_dictionary(annots[0].as_reference().unwrap())
                .unwrap();
            assert_eq!(d.get(b"Subtype").unwrap().as_name().unwrap(), b"Highlight");
            assert_eq!(
                d.get(b"Contents").unwrap().as_str().unwrap(),
                pdf_text("请核对联系人").as_str().unwrap()
            );
            let quad = nums(d.get(b"QuadPoints").unwrap());
            assert_eq!(quad.len(), 16);
            let g = PageGeometry {
                bounds: page_box(&out, p),
                rotate: rot.rem_euclid(360),
            };
            let expected = g.point(0.1, 0.2);
            assert!((quad[0] - expected.0).abs() < 0.001);
            assert!((quad[1] - expected.1).abs() < 0.001);
            let ap = d
                .get(b"AP")
                .unwrap()
                .as_dict()
                .unwrap()
                .get(b"N")
                .unwrap()
                .as_reference()
                .unwrap();
            assert!(
                out.get_object(ap)
                    .unwrap()
                    .as_stream()
                    .unwrap()
                    .content
                    .len()
                    > 40
            );
            // The original content is unchanged and surrounded by q/Q isolation before decorations.
            let old = original.get_page_content(original.get_pages()[&1]);
            let content = out.get_page_content(p);
            assert!(content.windows(old.len()).any(|w| w == old.as_slice()));
            assert!(content.starts_with(b"q\n"));
            assert!(content.windows(4).any(|w| w == b"\nQ\nq"));
            if let Ok(dir) = std::env::var("PDF_EXPORT_FIXTURES") {
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(
                    std::path::Path::new(&dir).join(format!("rotate-{rot}-{inherited}.pdf")),
                    &result,
                )
                .unwrap();
            }
        }
    }
}
#[test]
fn invalid_rectangles_do_not_generate_invalid_pdf_objects() {
    let g = PageGeometry {
        bounds: (0.0, 0.0, 600.0, 840.0),
        rotate: 270,
    };
    for r in [
        ExpRect {
            x: f64::NAN,
            y: 0.0,
            w: 0.1,
            h: 0.1,
        },
        ExpRect {
            x: 0.9,
            y: 0.0,
            w: 0.2,
            h: 0.1,
        },
        ExpRect {
            x: 0.1,
            y: 0.1,
            w: 0.0,
            h: 0.1,
        },
    ] {
        let a = ExpAnnot {
            rects: vec![r],
            ..Default::default()
        };
        assert!(highlight_dict(&a, g, "test").is_none());
    }
}
#[test]
fn crop_is_clipped_to_media_and_parent_cycle_stops() {
    let mut d = Document::load_mem(&fixture(270, true)).unwrap();
    let id = d.get_pages()[&1];
    d.get_dictionary_mut(id)
        .unwrap()
        .set("CropBox", pdf_nums(&[-10.0, -20.0, 680.0, 950.0]));
    assert_eq!(page_box(&d, id), (0.0, 0.0, 640.0, 900.0));
    d.get_dictionary_mut(id).unwrap().set("Parent", id);
    assert!(page_attr(&d, id, b"Missing").is_none());
}
#[test]
fn dropping_original_annotation_on_rotated_page_does_not_duplicate() {
    let mut d = Document::load_mem(&fixture(270, true)).unwrap();
    let p = d.get_pages()[&1];
    let old = d.add_object(
        dictionary! {"Type"=>"Annot","Subtype"=>"Text","Rect"=>pdf_nums(&[40.0,50.0,60.0,70.0])},
    );
    d.get_dictionary_mut(p)
        .unwrap()
        .set("Annots", vec![Object::Reference(old)]);
    let mut raw = vec![];
    d.save_to(&mut raw).unwrap();
    let out = Document::load_mem(
        &build_annotated_bytes("test", &raw, &[], &["1|Text|40.0,50.0,60.0,70.0".into()]).unwrap(),
    )
    .unwrap();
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
fn empty_annotations_and_already_applied_deletions_are_exportable() {
    let raw = fixture(270, true);
    assert_eq!(build_annotated_bytes("empty", &raw, &[], &[]).unwrap(), raw);
    assert_eq!(
        build_annotated_bytes("empty", &raw, &[], &["1|Text|40.0,50.0,60.0,70.0".into()]).unwrap(),
        raw
    );
}
#[test]
fn delete_all_native_annotations_keeps_page_content() {
    let mut d = Document::load_mem(&fixture(270, true)).unwrap();
    let p = d.get_pages()[&1];
    let annotations=[d.add_object(dictionary!{"Type"=>"Annot","Subtype"=>"Text","Rect"=>pdf_nums(&[40.0,50.0,60.0,70.0])}),d.add_object(dictionary!{"Type"=>"Annot","Subtype"=>"Highlight","Rect"=>pdf_nums(&[80.0,90.0,120.0,130.0])})];
    d.get_dictionary_mut(p)
        .unwrap()
        .set("Annots", annotations.map(Object::Reference).to_vec());
    let content = d.get_page_content(p);
    let mut raw = vec![];
    d.save_to(&mut raw).unwrap();
    let result = build_annotated_bytes(
        "all-deleted",
        &raw,
        &[],
        &[
            "1|Text|40.0,50.0,60.0,70.0".into(),
            "1|Highlight|80.0,90.0,120.0,130.0".into(),
        ],
    )
    .unwrap();
    let out = Document::load_mem(&result).unwrap();
    let p = out.get_pages()[&1];
    assert!(out
        .get_dictionary(p)
        .unwrap()
        .get(b"Annots")
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(out.get_page_content(p), content);
    assert_eq!(page_rotate(&out, p), 270);
}
#[test]
fn invalid_rotation_reports_error_not_shifted_output() {
    assert!(
        build_annotated_bytes("test", &fixture(45, false), &[sample()], &[])
            .unwrap_err()
            .contains("旋转角度")
    );
}

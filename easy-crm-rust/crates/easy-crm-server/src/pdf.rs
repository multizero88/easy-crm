use flate2::write::ZlibEncoder;
use flate2::Compression;
use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::Path;

#[derive(Clone)]
pub struct TtfFont {
    raw_bytes: Vec<u8>,
    units_per_em: u16,
    ascender: i16,
    descender: i16,
    bbox: [i16; 4],
    widths: Vec<u16>,
    cmap: HashMap<u32, u16>,
    pub used_gids: BTreeMap<u16, char>,
}

fn u16_be(b: &[u8], off: usize) -> u16 {
    u16::from_be_bytes([b[off], b[off + 1]])
}

fn i16_be(b: &[u8], off: usize) -> i16 {
    i16::from_be_bytes([b[off], b[off + 1]])
}

fn u32_be(b: &[u8], off: usize) -> u32 {
    u32::from_be_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

impl TtfFont {
    pub fn load_system(bold: bool) -> Option<Self> {
        let candidates: Vec<&str> = if bold {
            vec![
                "C:/Windows/Fonts/arialbd.ttf",
                "C:/Windows/Fonts/tahomabd.ttf",
                "C:/Windows/Fonts/segoeuib.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
                "C:/Windows/Fonts/arial.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            ]
        } else {
            vec![
                "C:/Windows/Fonts/arial.ttf",
                "C:/Windows/Fonts/tahoma.ttf",
                "C:/Windows/Fonts/segoeui.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
            ]
        };

        for p in candidates {
            if Path::new(p).exists() {
                if let Ok(bytes) = std::fs::read(p) {
                    if let Some(font) = Self::from_bytes(bytes) {
                        return Some(font);
                    }
                }
            }
        }
        None
    }

    pub fn from_bytes(raw_bytes: Vec<u8>) -> Option<Self> {
        if raw_bytes.len() < 12 {
            return None;
        }
        let num_tables = u16_be(&raw_bytes, 4) as usize;
        if raw_bytes.len() < 12 + num_tables * 16 {
            return None;
        }

        let mut tables: HashMap<[u8; 4], (usize, usize)> = HashMap::new();
        for i in 0..num_tables {
            let base = 12 + i * 16;
            let tag: [u8; 4] = raw_bytes[base..base + 4].try_into().ok()?;
            let offset = u32_be(&raw_bytes, base + 8) as usize;
            let length = u32_be(&raw_bytes, base + 12) as usize;
            if offset + length <= raw_bytes.len() {
                tables.insert(tag, (offset, length));
            }
        }

        let (head_off, head_len) = *tables.get(b"head")?;
        let (hhea_off, hhea_len) = *tables.get(b"hhea")?;
        let (hmtx_off, hmtx_len) = *tables.get(b"hmtx")?;
        let (cmap_off, cmap_len) = *tables.get(b"cmap")?;
        if head_len < 44 || hhea_len < 36 {
            return None;
        }

        let units_per_em = u16_be(&raw_bytes, head_off + 18).max(1);
        let bbox = [
            i16_be(&raw_bytes, head_off + 36),
            i16_be(&raw_bytes, head_off + 38),
            i16_be(&raw_bytes, head_off + 40),
            i16_be(&raw_bytes, head_off + 42),
        ];
        let ascender = i16_be(&raw_bytes, hhea_off + 4);
        let descender = i16_be(&raw_bytes, hhea_off + 6);
        let num_h_metrics = u16_be(&raw_bytes, hhea_off + 34) as usize;

        let mut widths = Vec::new();
        for i in 0..num_h_metrics {
            let pos = hmtx_off + i * 4;
            if pos + 4 > hmtx_off + hmtx_len {
                break;
            }
            widths.push(u16_be(&raw_bytes, pos));
        }

        let cmap = parse_cmap(&raw_bytes[cmap_off..cmap_off + cmap_len]);
        if cmap.is_empty() {
            return None;
        }

        Some(Self {
            raw_bytes,
            units_per_em,
            ascender,
            descender,
            bbox,
            widths,
            cmap,
            used_gids: BTreeMap::new(),
        })
    }

    pub fn glyph_id(&mut self, ch: char) -> u16 {
        let cp = ch as u32;
        let gid = self
            .cmap
            .get(&cp)
            .copied()
            .or_else(|| {
                // Fallback common typography symbols to ASCII equivalents if missing
                match ch {
                    '—' | '–' => self.cmap.get(&('-' as u32)).copied(),
                    '•' => self.cmap.get(&('*' as u32)).copied(),
                    '№' => self.cmap.get(&('#' as u32)).copied(),
                    _ => None,
                }
            })
            .unwrap_or(0);
        self.used_gids.entry(gid).or_insert(ch);
        gid
    }

    pub fn advance_1000(&self, gid: u16) -> u32 {
        let raw_w = if self.widths.is_empty() {
            500
        } else {
            let idx = (gid as usize).min(self.widths.len() - 1);
            self.widths[idx]
        };
        ((raw_w as f32) * 1000.0 / (self.units_per_em as f32)).round() as u32
    }

    pub fn measure_text(&mut self, text: &str, font_size: f32) -> f32 {
        let mut total = 0.0f32;
        for ch in text.chars() {
            let gid = self.glyph_id(ch);
            let w = self.advance_1000(gid) as f32;
            total += w * font_size / 1000.0;
        }
        total
    }

    pub fn encode_hex(&mut self, text: &str) -> String {
        let mut s = String::with_capacity(text.len() * 4 + 2);
        s.push('<');
        for ch in text.chars() {
            let gid = self.glyph_id(ch);
            use std::fmt::Write;
            let _ = write!(&mut s, "{:04X}", gid);
        }
        s.push('>');
        s
    }

    pub fn wrap_text(&mut self, text: &str, font_size: f32, max_width: f32) -> Vec<String> {
        let mut lines = Vec::new();
        for raw_line in text.split('\n') {
            if raw_line.trim().is_empty() {
                if !lines.is_empty() {
                    lines.push(String::new());
                }
                continue;
            }
            let mut cur = String::new();
            for word in raw_line.split_whitespace() {
                let candidate = if cur.is_empty() {
                    word.to_string()
                } else {
                    format!("{} {}", cur, word)
                };
                if self.measure_text(&candidate, font_size) <= max_width {
                    cur = candidate;
                } else if cur.is_empty() {
                    // Split overly long token character by character
                    let mut chunk = String::new();
                    for ch in word.chars() {
                        let next_c = format!("{}{}", chunk, ch);
                        if self.measure_text(&next_c, font_size) <= max_width || chunk.is_empty() {
                            chunk = next_c;
                        } else {
                            lines.push(chunk);
                            chunk = ch.to_string();
                        }
                    }
                    cur = chunk;
                } else {
                    lines.push(cur);
                    cur = word.to_string();
                }
            }
            if !cur.is_empty() {
                lines.push(cur);
            }
        }
        if lines.is_empty() {
            lines.push(String::new());
        }
        lines
    }
}

fn parse_cmap(data: &[u8]) -> HashMap<u32, u16> {
    let mut map = HashMap::new();
    if data.len() < 4 {
        return map;
    }
    let num_tables = u16_be(data, 2) as usize;
    let mut chosen_f12: Option<usize> = None;
    let mut chosen_f4: Option<usize> = None;

    for i in 0..num_tables {
        let rec = 4 + i * 8;
        if rec + 8 > data.len() {
            break;
        }
        let plat = u16_be(data, rec);
        let enc = u16_be(data, rec + 2);
        let off = u32_be(data, rec + 4) as usize;
        if off + 2 > data.len() {
            continue;
        }
        let fmt = u16_be(data, off);
        if (plat == 3 || plat == 0) && fmt == 12 {
            chosen_f12 = Some(off);
        } else if ((plat == 3 && enc == 1) || plat == 0) && fmt == 4 {
            chosen_f4 = Some(off);
        }
    }

    if let Some(off) = chosen_f4 {
        if off + 14 <= data.len() {
            let seg_count_x2 = u16_be(data, off + 6) as usize;
            let seg_count = seg_count_x2 / 2;
            let end_off = off + 14;
            let start_off = end_off + 2 * seg_count + 2;
            let delta_off = start_off + 2 * seg_count;
            let range_off = delta_off + 2 * seg_count;
            if range_off + 2 * seg_count <= data.len() {
                for i in 0..seg_count {
                    let end_code = u16_be(data, end_off + i * 2);
                    let start_code = u16_be(data, start_off + i * 2);
                    let id_delta = i16_be(data, delta_off + i * 2);
                    let id_range_pos = range_off + i * 2;
                    let id_range_offset = u16_be(data, id_range_pos);
                    if start_code == 0xFFFF && end_code == 0xFFFF {
                        continue;
                    }
                    for cp in start_code..=end_code {
                        let gid = if id_range_offset == 0 {
                            ((cp as i32) + (id_delta as i32)).rem_euclid(65536) as u16
                        } else {
                            let glyph_pos = id_range_pos
                                + (id_range_offset as usize)
                                + 2 * ((cp - start_code) as usize);
                            if glyph_pos + 2 <= data.len() {
                                let raw_g = u16_be(data, glyph_pos);
                                if raw_g != 0 {
                                    ((raw_g as i32) + (id_delta as i32)).rem_euclid(65536) as u16
                                } else {
                                    0
                                }
                            } else {
                                0
                            }
                        };
                        if gid != 0 {
                            map.insert(cp as u32, gid);
                        }
                    }
                }
            }
        }
    }

    if let Some(off) = chosen_f12 {
        if off + 16 <= data.len() {
            let num_groups = u32_be(data, off + 12) as usize;
            for g in 0..num_groups {
                let gpos = off + 16 + g * 12;
                if gpos + 12 > data.len() {
                    break;
                }
                let start_char = u32_be(data, gpos);
                let end_char = u32_be(data, gpos + 4);
                let start_gid = u32_be(data, gpos + 8);
                if end_char.saturating_sub(start_char) > 65535 {
                    continue;
                }
                for cp in start_char..=end_char {
                    let gid = start_gid + (cp - start_char);
                    if gid <= 65535 {
                        map.entry(cp).or_insert(gid as u16);
                    }
                }
            }
        }
    }

    map
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Align {
    Left,
    Center,
    Right,
}

#[derive(Clone)]
pub struct PdfCell {
    pub text: String,
    pub bold: bool,
    pub align: Align,
    pub bg_rgb: Option<(f32, f32, f32)>,
    pub text_rgb: (f32, f32, f32),
}

impl PdfCell {
    pub fn plain(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            bold: false,
            align: Align::Left,
            bg_rgb: None,
            text_rgb: (0.06, 0.09, 0.16),
        }
    }

    pub fn bold(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            bold: true,
            align: Align::Left,
            bg_rgb: None,
            text_rgb: (0.06, 0.09, 0.16),
        }
    }

    pub fn header(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            bold: true,
            align: Align::Center,
            bg_rgb: Some((0.10, 0.14, 0.22)),
            text_rgb: (1.0, 1.0, 1.0),
        }
    }
}

pub struct PdfBuilder {
    pub width: f32,
    pub height: f32,
    pub margin: f32,
    pub reg: TtfFont,
    pub bold: TtfFont,
    pages: Vec<String>,
    cur_stream: String,
    pub cur_y: f32,
}

impl PdfBuilder {
    pub fn new(landscape: bool, margin: f32) -> anyhow::Result<Self> {
        let reg = TtfFont::load_system(false)
            .ok_or_else(|| anyhow::anyhow!("Не найден TrueType шрифт с поддержкой кириллицы"))?;
        let bold = TtfFont::load_system(true).unwrap_or_else(|| reg.clone());
        let (width, height) = if landscape {
            (841.89, 595.28)
        } else {
            (595.28, 841.89)
        };
        Ok(Self {
            width,
            height,
            margin,
            reg,
            bold,
            pages: Vec::new(),
            cur_stream: String::new(),
            cur_y: height - margin,
        })
    }

    pub fn new_page(&mut self) {
        if !self.cur_stream.is_empty() {
            let done = std::mem::take(&mut self.cur_stream);
            self.pages.push(done);
        }
        self.cur_y = self.height - self.margin;
    }

    pub fn content_width(&self) -> f32 {
        self.width - 2.0 * self.margin
    }

    pub fn ensure_space(&mut self, needed: f32) -> bool {
        if self.cur_y - needed < self.margin {
            self.new_page();
            true
        } else {
            false
        }
    }

    pub fn draw_text_line(
        &mut self,
        x: f32,
        y: f32,
        text: &str,
        font_size: f32,
        is_bold: bool,
        rgb: (f32, f32, f32),
    ) {
        let (font_ref, hex) = if is_bold {
            ("/F2", self.bold.encode_hex(text))
        } else {
            ("/F1", self.reg.encode_hex(text))
        };
        use std::fmt::Write;
        let _ = writeln!(
            &mut self.cur_stream,
            "BT {} {:.2} Tf {:.3} {:.3} {:.3} rg 1 0 0 1 {:.2} {:.2} Tm {} Tj ET",
            font_ref, font_size, rgb.0, rgb.1, rgb.2, x, y, hex
        );
    }

    pub fn add_paragraph(&mut self, text: &str, font_size: f32, is_bold: bool, rgb: (f32, f32, f32), align: Align) {
        let max_w = self.content_width();
        let lines = if is_bold {
            self.bold.wrap_text(text, font_size, max_w)
        } else {
            self.reg.wrap_text(text, font_size, max_w)
        };
        let line_h = font_size * 1.35;
        for line in lines {
            self.ensure_space(line_h + 2.0);
            let w = if is_bold {
                self.bold.measure_text(&line, font_size)
            } else {
                self.reg.measure_text(&line, font_size)
            };
            let x = match align {
                Align::Left => self.margin,
                Align::Center => self.margin + ((max_w - w) * 0.5).max(0.0),
                Align::Right => self.margin + (max_w - w).max(0.0),
            };
            let baseline_y = self.cur_y - font_size;
            self.draw_text_line(x, baseline_y, &line, font_size, is_bold, rgb);
            self.cur_y -= line_h;
        }
    }

    pub fn add_spacer(&mut self, pt: f32) {
        self.cur_y -= pt;
    }

    pub fn draw_rect_fill(&mut self, x: f32, y_bottom: f32, w: f32, h: f32, rgb: (f32, f32, f32)) {
        use std::fmt::Write;
        let _ = writeln!(
            &mut self.cur_stream,
            "{:.3} {:.3} {:.3} rg {:.2} {:.2} {:.2} {:.2} re f",
            rgb.0, rgb.1, rgb.2, x, y_bottom, w, h
        );
    }

    pub fn draw_rect_stroke(&mut self, x: f32, y_bottom: f32, w: f32, h: f32, rgb: (f32, f32, f32), lw: f32) {
        use std::fmt::Write;
        let _ = writeln!(
            &mut self.cur_stream,
            "{:.2} w {:.3} {:.3} {:.3} RG {:.2} {:.2} {:.2} {:.2} re S",
            lw, rgb.0, rgb.1, rgb.2, x, y_bottom, w, h
        );
    }

    pub fn add_table(&mut self, col_widths: &[f32], headers: &[PdfCell], rows: &[Vec<PdfCell>], font_size: f32) {
        self.draw_row(col_widths, headers, font_size, 3.0);
        for (idx, row) in rows.iter().enumerate() {
            let row_h = self.measure_row_height(col_widths, row, font_size, 3.0);
            if self.cur_y - row_h < self.margin {
                self.new_page();
                self.draw_row(col_widths, headers, font_size, 3.0);
            }
            // Alternate soft zebra tint for cells without explicit bg
            let default_bg = if idx % 2 == 1 {
                Some((0.97, 0.98, 0.99))
            } else {
                Some((1.0, 1.0, 1.0))
            };
            let styled_row: Vec<PdfCell> = row
                .iter()
                .map(|c| {
                    let mut cc = c.clone();
                    if cc.bg_rgb.is_none() {
                        cc.bg_rgb = default_bg;
                    }
                    cc
                })
                .collect();
            self.draw_row(col_widths, &styled_row, font_size, 3.0);
        }
    }

    fn measure_row_height(&mut self, col_widths: &[f32], row: &[PdfCell], font_size: f32, pad: f32) -> f32 {
        let mut max_lines = 1usize;
        let line_h = font_size * 1.25;
        for (col_idx, cell) in row.iter().enumerate() {
            let cw = *col_widths.get(col_idx).unwrap_or(&60.0);
            let usable = (cw - 2.0 * pad).max(8.0);
            let lines = if cell.bold {
                self.bold.wrap_text(&cell.text, font_size, usable)
            } else {
                self.reg.wrap_text(&cell.text, font_size, usable)
            };
            max_lines = max_lines.max(lines.len());
        }
        (max_lines as f32) * line_h + 2.0 * pad
    }

    fn draw_row(&mut self, col_widths: &[f32], row: &[PdfCell], font_size: f32, pad: f32) {
        let line_h = font_size * 1.25;
        let mut wrapped_cols: Vec<Vec<String>> = Vec::with_capacity(row.len());
        let mut max_lines = 1usize;
        for (col_idx, cell) in row.iter().enumerate() {
            let cw = *col_widths.get(col_idx).unwrap_or(&60.0);
            let usable = (cw - 2.0 * pad).max(8.0);
            let lines = if cell.bold {
                self.bold.wrap_text(&cell.text, font_size, usable)
            } else {
                self.reg.wrap_text(&cell.text, font_size, usable)
            };
            max_lines = max_lines.max(lines.len());
            wrapped_cols.push(lines);
        }
        let row_h = (max_lines as f32) * line_h + 2.0 * pad;
        let y_bottom = self.cur_y - row_h;

        let mut x = self.margin;
        for (col_idx, cell) in row.iter().enumerate() {
            let cw = *col_widths.get(col_idx).unwrap_or(&60.0);
            if let Some(bg) = cell.bg_rgb {
                self.draw_rect_fill(x, y_bottom, cw, row_h, bg);
            }
            self.draw_rect_stroke(x, y_bottom, cw, row_h, (0.80, 0.83, 0.88), 0.5);

            let lines = &wrapped_cols[col_idx];
            let block_h = (lines.len() as f32) * line_h;
            let start_top = y_bottom + row_h - ((row_h - block_h) * 0.5);
            for (li, l) in lines.iter().enumerate() {
                let lw = if cell.bold {
                    self.bold.measure_text(l, font_size)
                } else {
                    self.reg.measure_text(l, font_size)
                };
                let tx = match cell.align {
                    Align::Left => x + pad,
                    Align::Center => x + ((cw - lw) * 0.5).max(pad),
                    Align::Right => x + (cw - pad - lw).max(pad),
                };
                let ty = start_top - ((li as f32) * line_h) - font_size * 0.85;
                self.draw_text_line(tx, ty, l, font_size, cell.bold, cell.text_rgb);
            }
            x += cw;
        }
        self.cur_y -= row_h;
    }

    pub fn finish(mut self) -> Vec<u8> {
        if !self.cur_stream.is_empty() || self.pages.is_empty() {
            let done = std::mem::take(&mut self.cur_stream);
            self.pages.push(done);
        }

        // Build PDF objects dynamically:
        // 1: Catalog
        // 2: Pages
        // 3..: Page & Content stream pairs, followed by 2 embedded Type0 fonts
        let mut objects: Vec<Vec<u8>> = Vec::new();
        let num_pages = self.pages.len();

        // Reserve indices:
        // Obj 1: Catalog
        // Obj 2: Pages
        // Font Regular objects: 3..8 (Type0, Descendant, FontDescriptor, FontFile2, ToUnicode)
        // Font Bold objects:    8..13
        // Pages start at 13 (each page uses 2 objects: Page, ContentStream)
        let f1_base = 3usize;
        let f2_base = 8usize;
        let pages_start = 13usize;

        let mut page_refs = Vec::with_capacity(num_pages);
        for i in 0..num_pages {
            page_refs.push(format!("{} 0 R", pages_start + i * 2));
        }

        // Obj 1: Catalog
        objects.push(b"<< /Type /Catalog /Pages 2 0 R >>".to_vec());
        // Obj 2: Pages
        objects.push(
            format!(
                "<< /Type /Pages /Kids [{}] /Count {} >>",
                page_refs.join(" "),
                num_pages
            )
            .into_bytes(),
        );

        // Build Font 1 (Regular) & Font 2 (Bold) objects
        for (font, base_id, post_name) in [
            (&self.reg, f1_base, "EasyCRMReg"),
            (&self.bold, f2_base, "EasyCRMBold"),
        ] {
            let cid_id = base_id + 1;
            let desc_id = base_id + 2;
            let file_id = base_id + 3;
            let uni_id = base_id + 4;

            // base_id: Type0
            objects.push(
                format!(
                    "<< /Type /Font /Subtype /Type0 /BaseFont /{} /Encoding /Identity-H /DescendantFonts [{} 0 R] /ToUnicode {} 0 R >>",
                    post_name, cid_id, uni_id
                )
                .into_bytes(),
            );

            // Widths array /W [ gid [w] ... ]
            let mut w_str = String::new();
            for &gid in font.used_gids.keys() {
                use std::fmt::Write;
                let _ = write!(&mut w_str, "{} [{}] ", gid, font.advance_1000(gid));
            }

            // cid_id: CIDFontType2
            objects.push(
                format!(
                    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /{} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor {} 0 R /CIDToGIDMap /Identity /DW 500 /W [{}] >>",
                    post_name, desc_id, w_str.trim()
                )
                .into_bytes(),
            );

            let scale = 1000.0 / (font.units_per_em as f32);
            let asc = ((font.ascender as f32) * scale).round() as i32;
            let desc = ((font.descender as f32) * scale).round() as i32;
            let bx0 = ((font.bbox[0] as f32) * scale).round() as i32;
            let by0 = ((font.bbox[1] as f32) * scale).round() as i32;
            let bx1 = ((font.bbox[2] as f32) * scale).round() as i32;
            let by1 = ((font.bbox[3] as f32) * scale).round() as i32;

            // desc_id: FontDescriptor
            objects.push(
                format!(
                    "<< /Type /FontDescriptor /FontName /{} /Flags 32 /FontBBox [{} {} {} {}] /ItalicAngle 0 /Ascent {} /Descent {} /CapHeight {} /StemV 80 /FontFile2 {} 0 R >>",
                    post_name, bx0, by0, bx1, by1, asc, desc, asc.max(700), file_id
                )
                .into_bytes(),
            );

            // file_id: FontFile2 compressed stream
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
            let _ = enc.write_all(&font.raw_bytes);
            let compressed_font = enc.finish().unwrap_or_else(|_| font.raw_bytes.clone());
            let mut font_obj = format!(
                "<< /Length {} /Length1 {} /Filter /FlateDecode >>\nstream\n",
                compressed_font.len(),
                font.raw_bytes.len()
            )
            .into_bytes();
            font_obj.extend_from_slice(&compressed_font);
            font_obj.extend_from_slice(b"\nendstream");
            objects.push(font_obj);

            // uni_id: ToUnicode CMap
            let entries: Vec<(u16, char)> = font.used_gids.iter().map(|(&g, &c)| (g, c)).collect();
            let mut cmap_str = String::from(
                "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
            );
            for chunk in entries.chunks(90) {
                use std::fmt::Write;
                let _ = writeln!(&mut cmap_str, "{} beginbfchar", chunk.len());
                for &(gid, ch) in chunk {
                    let mut utf16 = [0u16; 2];
                    let units = ch.encode_utf16(&mut utf16);
                    let mut uhex = String::new();
                    for u in units.iter() {
                        let _ = write!(&mut uhex, "{:04X}", u);
                    }
                    let _ = writeln!(&mut cmap_str, "<{:04X}> <{}>", gid, uhex);
                }
                cmap_str.push_str("endbfchar\n");
            }
            cmap_str.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend");
            let uni_bytes = cmap_str.into_bytes();
            let mut uni_obj = format!("<< /Length {} >>\nstream\n", uni_bytes.len()).into_bytes();
            uni_obj.extend_from_slice(&uni_bytes);
            uni_obj.extend_from_slice(b"\nendstream");
            objects.push(uni_obj);
        }

        // Page + Content stream pairs
        for (i, stream_str) in self.pages.iter().enumerate() {
            let content_id = pages_start + i * 2 + 1;
            let page_dict = format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {:.2} {:.2}] /Resources << /Font << /F1 {} 0 R /F2 {} 0 R >> >> /Contents {} 0 R >>",
                self.width, self.height, f1_base, f2_base, content_id
            );
            objects.push(page_dict.into_bytes());

            let raw_content = stream_str.as_bytes();
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
            let _ = enc.write_all(raw_content);
            let compressed = enc.finish().unwrap_or_else(|_| raw_content.to_vec());
            let mut content_obj = format!(
                "<< /Length {} /Filter /FlateDecode >>\nstream\n",
                compressed.len()
            )
            .into_bytes();
            content_obj.extend_from_slice(&compressed);
            content_obj.extend_from_slice(b"\nendstream");
            objects.push(content_obj);
        }

        // Assemble valid PDF 1.4 xref binary
        let mut out: Vec<u8> = Vec::with_capacity(262_144);
        out.extend_from_slice(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
        let mut offsets: Vec<usize> = Vec::with_capacity(objects.len() + 1);
        offsets.push(0);
        for (idx, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", idx + 1).as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref_pos = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes());
        for off in &offsets[1..] {
            out.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
                objects.len() + 1,
                xref_pos
            )
            .as_bytes(),
        );
        out
    }
}

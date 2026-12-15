//! T-P-23 测试插件：一个入口名对应一种行为，用来验证限额、能力桥与 HTTP 桥。
//! 默认构建 bridged world（导入 jianzhi:plugin/host），`--features pure` 构建没有 import 的 pure world。

#[cfg(not(feature = "pure"))]
wit_bindgen::generate!({ world: "bridged", path: "../../wit" });
#[cfg(feature = "pure")]
wit_bindgen::generate!({ world: "pure", path: "../../wit" });

struct Plugin;

fn spin() -> ! {
    let mut x: u64 = 0;
    loop {
        x = std::hint::black_box(x.wrapping_add(1));
    }
}

fn grow() -> String {
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    loop {
        let mut v = vec![0u8; 1 << 20];
        v[0] = chunks.len() as u8;
        chunks.push(std::hint::black_box(v));
    }
}

/// 平台把调用输入序列化为 JSON 文本交给插件；测试入口的输入是 JSON 字符串 `"a|b|c"`，这里取出其中的文字
#[cfg(not(feature = "pure"))]
fn unjson(input: &str) -> String {
    let s = input.trim();
    if !(s.len() >= 2 && s.starts_with('"') && s.ends_with('"')) {
        return s.to_string();
    }
    let mut out = String::new();
    let mut chars = s[1..s.len() - 1].chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some(other) => out.push(other),
                None => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// 输入格式：`a|b|c`，按竖线切分
#[cfg(not(feature = "pure"))]
fn parts(input: &str) -> Vec<String> {
    unjson(input).split('|').map(|s| s.to_string()).collect()
}

#[cfg(not(feature = "pure"))]
fn show(r: Result<String, String>) -> String {
    match r {
        Ok(v) => format!("ok:{v}"),
        Err(e) => format!("err:{e}"),
    }
}

impl Guest for Plugin {
    fn run(entry: String, input: String) -> Result<String, String> {
        match entry.as_str() {
            // 原样返回（输入输出都是 JSON 文本）
            "echo" => Ok(input),
            // 把 {"text":"..."} 中的文字转为大写：返回 {"text":"..."}
            "upper" => Ok(input.to_uppercase()),
            "spin" => spin(),
            "grow" => Ok(grow()),
            "fail" => Err(format!("{{\"code\":\"FIXTURE_FAILED\",\"message\":{input}}}")),
            "trap" => panic!("fixture trap"),
            // 返回 N 个字节的 JSON 字符串
            "big" => Ok(format!("\"{}\"", "x".repeat(input.trim().parse::<usize>().unwrap_or(1024)))),
            #[cfg(not(feature = "pure"))]
            // capability|input
            "call" => {
                let p = parts(&input);
                let arg = p.get(1).cloned().unwrap_or_else(|| "{}".into());
                Ok(serde_like(&show(jianzhi::plugin::host::call(&p[0], &arg))))
            }
            #[cfg(not(feature = "pure"))]
            // capability|input|n：连续调用 n 次，返回每次的结果（换行分隔）
            "call-n" => {
                let p = parts(&input);
                let arg = p.get(1).cloned().unwrap_or_else(|| "{}".into());
                let n: usize = p.get(2).and_then(|s| s.parse().ok()).unwrap_or(1);
                let mut out = Vec::new();
                for _ in 0..n {
                    out.push(show(jianzhi::plugin::host::call(&p[0], &arg)));
                }
                Ok(serde_like(&out.join("\n")))
            }
            #[cfg(not(feature = "pure"))]
            // capability|input：先调用能力，再进入死循环（验证桥等待不计入 CPU 时间）
            "call-then-spin" => {
                let p = parts(&input);
                let arg = p.get(1).cloned().unwrap_or_else(|| "{}".into());
                let _ = jianzhi::plugin::host::call(&p[0], &arg);
                spin()
            }
            #[cfg(not(feature = "pure"))]
            // connection|operation|request
            "http" => {
                let p = parts(&input);
                let req = p.get(2).cloned().unwrap_or_else(|| "{}".into());
                Ok(serde_like(&show(jianzhi::plugin::host::http(&p[0], p.get(1).map(|s| s.as_str()).unwrap_or(""), &req))))
            }
            #[cfg(not(feature = "pure"))]
            "log" => {
                jianzhi::plugin::host::log(1, &unjson(&input));
                Ok("\"logged\"".into())
            }
            _ => Err(format!("{{\"code\":\"UNKNOWN_ENTRY\",\"message\":\"{entry}\"}}")),
        }
    }
}

/// 把任意文本包成 JSON 字符串（只转义引号、反斜杠与换行，足够测试用）
#[cfg(not(feature = "pure"))]
fn serde_like(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

export!(Plugin);

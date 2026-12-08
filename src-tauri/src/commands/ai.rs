use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTestRequest {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub api_format: String, // "openai" | "openai-responses" | "anthropic" | "azure"
    #[serde(default)]
    pub azure_api_version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatRequest {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub api_format: String,
    #[serde(default)]
    pub azure_api_version: String,
    pub system_prompt: String,
    pub user_message: String,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
}

fn default_max_tokens() -> u32 {
    2048
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatWithImageRequest {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub api_format: String,
    #[serde(default)]
    pub azure_api_version: String,
    pub system_prompt: String,
    pub user_message: String,
    pub image_base64: String,
}

struct AiEndpoint {
    url: String,
    api_format: String,
}

/// Resolve the API key to send: `{env:NAME}` reads the environment variable
/// NAME, anything else is used as-is.
fn resolve_api_key_with(
    api_key: &str,
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<String, String> {
    let trimmed = api_key.trim();
    if let Some(name) = trimmed
        .strip_prefix("{env:")
        .and_then(|rest| rest.strip_suffix('}'))
    {
        let name = name.trim();
        return lookup(name)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| format!("Environment variable '{}' is not set", name));
    }
    Ok(trimmed.to_string())
}

fn resolve_api_key(api_key: &str) -> Result<String, String> {
    resolve_api_key_with(api_key, |name| std::env::var(name).ok())
}

fn build_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| e.to_string())
}

fn build_endpoint(base_url: &str, api_format: &str, azure_api_version: &str) -> AiEndpoint {
    let url = match api_format {
        "anthropic" => format!("{}/messages", base_url.trim_end_matches('/')),
        "azure" => {
            let ver = if azure_api_version.is_empty() {
                "2024-12-01-preview"
            } else {
                azure_api_version
            };
            format!(
                "{}/chat/completions?api-version={}",
                base_url.trim_end_matches('/'),
                ver
            )
        }
        "openai-responses" => format!("{}/responses", base_url.trim_end_matches('/')),
        _ => format!("{}/chat/completions", base_url.trim_end_matches('/')),
    };
    AiEndpoint {
        url,
        api_format: api_format.to_string(),
    }
}

fn build_request(
    client: &reqwest::Client,
    endpoint: &AiEndpoint,
    api_key: &str,
) -> reqwest::RequestBuilder {
    match endpoint.api_format.as_str() {
        "anthropic" => client
            .post(&endpoint.url)
            .header("Content-Type", "application/json")
            .header("x-api-key", api_key)
            .header("anthropic-version", "2023-06-01"),
        "azure" => client
            .post(&endpoint.url)
            .header("Content-Type", "application/json")
            .header("api-key", api_key),
        _ => client
            .post(&endpoint.url)
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {}", api_key)),
    }
}

/// True for the OpenAI-compatible Chat Completions format (not Anthropic, Azure or Responses).
fn is_chat_completions(api_format: &str) -> bool {
    !matches!(api_format, "anthropic" | "azure" | "openai-responses")
}

/// Rename `max_tokens` to `max_completion_tokens` in a Chat Completions body.
fn use_max_completion_tokens(body: &mut serde_json::Value) {
    if let Some(obj) = body.as_object_mut() {
        if let Some(v) = obj.remove("max_tokens") {
            obj.insert("max_completion_tokens".to_string(), v);
        }
    }
}

/// True when a server rejected `max_tokens` and asks for `max_completion_tokens`.
fn rejects_max_tokens(status: u16, body: &str) -> bool {
    status == 400 && body.contains("max_tokens") && body.contains("max_completion_tokens")
}

/// POST an OpenAI-compatible Chat Completions request. Newer OpenAI models reject
/// `max_tokens` and require `max_completion_tokens`, while many compatible servers
/// only know `max_tokens`: use the new name for api.openai.com, and retry once with
/// it when another server rejects the old one.
async fn send_chat_completions(
    client: &reqwest::Client,
    url: &str,
    api_key: &str,
    mut body: serde_json::Value,
) -> Result<reqwest::Response, String> {
    if url.contains("api.openai.com") {
        use_max_completion_tokens(&mut body);
    }
    let send = |body: &serde_json::Value| {
        client
            .post(url)
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {}", api_key))
            .json(body)
            .send()
    };
    let res = send(&body).await.map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    if status != 400 || body.get("max_tokens").is_none() {
        return Ok(res);
    }
    let text = res.text().await.unwrap_or_default();
    if !rejects_max_tokens(status, &text) {
        return Err(format!("HTTP {}: {}", status, truncate_chars(&text, 500)));
    }
    use_max_completion_tokens(&mut body);
    send(&body).await.map_err(|e| e.to_string())
}

fn truncate_chars(s: &str, max: usize) -> &str {
    match s.char_indices().nth(max) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

async fn parse_ai_response(res: reqwest::Response, api_format: &str) -> Result<String, String> {
    let status = res.status().as_u16();
    let body = res.text().await.unwrap_or_default();

    if status < 200 || status >= 300 {
        let truncated: &str = if body.len() > 500 {
            match body.char_indices().nth(500) {
                Some((idx, _)) => &body[..idx],
                None => &body,
            }
        } else {
            &body
        };
        return Err(format!("HTTP {}: {}", status, truncated));
    }

    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("JSON parse error: {}", e))?;

    let text = if api_format == "anthropic" {
        json["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .to_string()
    } else if api_format == "openai-responses" {
        extract_responses_text(&json)
    } else {
        json["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("")
            .to_string()
    };

    Ok(text)
}

/// Extract the assistant text from an OpenAI Responses API result.
/// Concatenates every `output_text` part of every `message` output item;
/// falls back to the top-level `output_text` some compatible servers return.
fn extract_responses_text(json: &serde_json::Value) -> String {
    let mut text = String::new();
    if let Some(items) = json["output"].as_array() {
        for item in items.iter().filter(|i| i["type"] == "message") {
            if let Some(parts) = item["content"].as_array() {
                for part in parts.iter().filter(|p| p["type"] == "output_text") {
                    text.push_str(part["text"].as_str().unwrap_or(""));
                }
            }
        }
    }
    if text.is_empty() {
        if let Some(t) = json["output_text"].as_str() {
            text.push_str(t);
        }
    }
    text
}

#[tauri::command]
pub async fn ai_test_connection(req: AiTestRequest) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let api_key = resolve_api_key(&req.api_key)?;

    let res = match req.api_format.as_str() {
        "anthropic" => {
            let url = format!("{}/messages", req.base_url.trim_end_matches('/'));
            client
                .post(&url)
                .header("Content-Type", "application/json")
                .header("x-api-key", &api_key)
                .header("anthropic-version", "2023-06-01")
                .json(&serde_json::json!({
                    "model": req.model,
                    "max_tokens": 16,
                    "messages": [{"role": "user", "content": "hi"}]
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?
        }
        "azure" => {
            let api_version = if req.azure_api_version.is_empty() {
                "2024-12-01-preview".to_string()
            } else {
                req.azure_api_version.clone()
            };
            let url = format!(
                "{}/chat/completions?api-version={}",
                req.base_url.trim_end_matches('/'),
                api_version
            );
            client
                .post(&url)
                .header("Content-Type", "application/json")
                .header("api-key", &api_key)
                .json(&serde_json::json!({
                    "messages": [{"role": "user", "content": "hi"}],
                    "max_completion_tokens": 16
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?
        }
        "openai-responses" => {
            let url = format!("{}/responses", req.base_url.trim_end_matches('/'));
            client
                .post(&url)
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {}", api_key))
                .json(&serde_json::json!({
                    "model": req.model,
                    "input": "hi",
                    "max_output_tokens": 16
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?
        }
        _ => {
            // OpenAI compatible
            let url = format!("{}/chat/completions", req.base_url.trim_end_matches('/'));
            let body = serde_json::json!({
                "model": req.model,
                "messages": [{"role": "user", "content": "hi"}],
                "max_tokens": 16
            });
            send_chat_completions(&client, &url, &api_key, body).await?
        }
    };

    let status = res.status().as_u16();
    if status >= 200 && status < 300 {
        Ok("ok".to_string())
    } else {
        let body = res.text().await.unwrap_or_default();
        let truncated: &str = if body.len() > 200 {
            match body.char_indices().nth(200) {
                Some((idx, _)) => &body[..idx],
                None => &body,
            }
        } else {
            &body
        };
        Err(format!("{}: {}", status, truncated))
    }
}

#[tauri::command]
pub async fn ai_chat(req: AiChatRequest) -> Result<String, String> {
    let client = build_client(60)?;
    let endpoint = build_endpoint(&req.base_url, &req.api_format, &req.azure_api_version);

    let max_tokens = req.max_tokens;
    let body = match req.api_format.as_str() {
        "anthropic" => serde_json::json!({
            "model": req.model,
            "max_tokens": max_tokens,
            "system": req.system_prompt,
            "messages": [{"role": "user", "content": req.user_message}]
        }),
        "azure" => serde_json::json!({
            "messages": [
                {"role": "system", "content": req.system_prompt},
                {"role": "user", "content": req.user_message}
            ],
            "max_completion_tokens": max_tokens
        }),
        "openai-responses" => serde_json::json!({
            "model": req.model,
            "instructions": req.system_prompt,
            "input": [{"role": "user", "content": req.user_message}],
            "max_output_tokens": max_tokens
        }),
        _ => serde_json::json!({
            "model": req.model,
            "messages": [
                {"role": "system", "content": req.system_prompt},
                {"role": "user", "content": req.user_message}
            ],
            "max_tokens": max_tokens
        }),
    };

    let api_key = resolve_api_key(&req.api_key)?;
    let res = if is_chat_completions(&req.api_format) {
        send_chat_completions(&client, &endpoint.url, &api_key, body).await?
    } else {
        build_request(&client, &endpoint, &api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| e.to_string())?
    };

    parse_ai_response(res, &req.api_format).await
}

#[tauri::command]
pub async fn ai_chat_with_image(req: AiChatWithImageRequest) -> Result<String, String> {
    let client = build_client(60)?;
    let endpoint = build_endpoint(&req.base_url, &req.api_format, &req.azure_api_version);

    let data_url = format!("data:image/png;base64,{}", req.image_base64);

    let body = match req.api_format.as_str() {
        "anthropic" => serde_json::json!({
            "model": req.model,
            "max_tokens": 256,
            "system": req.system_prompt,
            "messages": [{
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/png",
                            "data": req.image_base64
                        }
                    },
                    {"type": "text", "text": req.user_message}
                ]
            }]
        }),
        "azure" => serde_json::json!({
            "messages": [
                {"role": "system", "content": req.system_prompt},
                {
                    "role": "user",
                    "content": [
                        {"type": "image_url", "image_url": {"url": data_url}},
                        {"type": "text", "text": req.user_message}
                    ]
                }
            ],
            "max_completion_tokens": 256
        }),
        "openai-responses" => serde_json::json!({
            "model": req.model,
            "instructions": req.system_prompt,
            "input": [{
                "role": "user",
                "content": [
                    {"type": "input_image", "image_url": data_url},
                    {"type": "input_text", "text": req.user_message}
                ]
            }],
            "max_output_tokens": 256
        }),
        _ => serde_json::json!({
            "model": req.model,
            "messages": [
                {"role": "system", "content": req.system_prompt},
                {
                    "role": "user",
                    "content": [
                        {"type": "image_url", "image_url": {"url": data_url}},
                        {"type": "text", "text": req.user_message}
                    ]
                }
            ],
            "max_tokens": 256
        }),
    };

    let api_key = resolve_api_key(&req.api_key)?;
    let res = if is_chat_completions(&req.api_format) {
        send_chat_completions(&client, &endpoint.url, &api_key, body).await?
    } else {
        build_request(&client, &endpoint, &api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| e.to_string())?
    };

    parse_ai_response(res, &req.api_format).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(name: &str) -> Option<String> {
        match name {
            "GEMINI_API_KEY" => Some("from-env".into()),
            "EMPTY_VAR" => Some(String::new()),
            _ => None,
        }
    }

    #[test]
    fn api_key_literal_is_used_as_is() {
        assert_eq!(resolve_api_key_with(" sk-1 ", env).unwrap(), "sk-1");
        // An empty key is not read from any environment variable
        assert_eq!(resolve_api_key_with("", env).unwrap(), "");
    }

    #[test]
    fn env_reference_reads_named_variable() {
        assert_eq!(resolve_api_key_with("{env:GEMINI_API_KEY}", env).unwrap(), "from-env");
        assert!(resolve_api_key_with("{env:MISSING}", env).is_err());
        assert!(resolve_api_key_with("{env:EMPTY_VAR}", env).is_err());
    }

    #[test]
    fn max_tokens_is_renamed_for_completion_tokens() {
        let mut body = serde_json::json!({"model": "m", "max_tokens": 16});
        use_max_completion_tokens(&mut body);
        assert!(body.get("max_tokens").is_none());
        assert_eq!(body["max_completion_tokens"], 16);
    }

    #[test]
    fn detects_servers_that_reject_max_tokens() {
        let msg = r#"{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."}}"#;
        assert!(rejects_max_tokens(400, msg));
        assert!(!rejects_max_tokens(401, msg));
        assert!(!rejects_max_tokens(400, r#"{"error":{"message":"bad model"}}"#));
        assert!(is_chat_completions("openai"));
        assert!(!is_chat_completions("openai-responses"));
        assert!(!is_chat_completions("azure"));
    }

    #[test]
    fn responses_endpoint_uses_responses_path() {
        let ep = build_endpoint("https://api.example.com/v1/", "openai-responses", "");
        assert_eq!(ep.url, "https://api.example.com/v1/responses");
        let ep = build_endpoint("https://api.example.com/v1", "openai", "");
        assert_eq!(ep.url, "https://api.example.com/v1/chat/completions");
    }

    #[test]
    fn extract_responses_text_joins_message_parts() {
        let json = serde_json::json!({
            "output": [
                {"type": "reasoning", "summary": []},
                {"type": "message", "content": [
                    {"type": "output_text", "text": "Hello, "},
                    {"type": "output_text", "text": "world"}
                ]}
            ]
        });
        assert_eq!(extract_responses_text(&json), "Hello, world");
    }

    #[test]
    fn extract_responses_text_falls_back_to_output_text() {
        let json = serde_json::json!({"output_text": "fallback"});
        assert_eq!(extract_responses_text(&json), "fallback");
    }
}

use extism_pdk::*;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliInput {
    extra_args: Vec<String>,
}

#[plugin_fn]
pub fn helm_plugin_main(Json(input): Json<CliInput>) -> FnResult<String> {
    let label = config::get("label")?.unwrap_or_default();
    let plugin_name = std::env::var("HELM_PLUGIN_NAME").unwrap_or_default();
    let namespace = std::env::var("HELM_NAMESPACE").unwrap_or_default();
    std::fs::write("/tmp/helm-plugin-extism-fixture", "ready")?;
    println!("Extism CLI plugin received {} argument(s): {} with label {} for plugin {} in namespace {}", input.extra_args.len(), input.extra_args.join(" "), label, plugin_name, namespace);
    Ok("done".to_string())
}

#[derive(Deserialize)]
struct GetterInput {
    href: String,
}

#[derive(Serialize)]
struct GetterOutput {
    data: String,
}

#[plugin_fn]
pub fn helm_getter_main(Json(input): Json<GetterInput>) -> FnResult<Json<GetterOutput>> {
    Ok(Json(GetterOutput {
        data: base64::engine::general_purpose::STANDARD.encode(input.href),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PostRendererInput {
    manifests: String,
    extra_args: Vec<String>,
}

#[derive(Serialize)]
struct PostRendererOutput {
    manifests: String,
}

#[plugin_fn]
pub fn helm_post_renderer_main(Json(input): Json<PostRendererInput>) -> FnResult<Json<PostRendererOutput>> {
    let suffix = input.extra_args.join(" ");
    Ok(Json(PostRendererOutput {
        manifests: format!("{}{}", input.manifests, suffix),
    }))
}

//! `GET /api/v1/machines` says beside a machine what build its connected
//! runner said it is on — what tells a fleet's state apart from the semver.

mod common;

use berry_store::NewRunnerBuild;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

async fn connect_runner_on(hub: &Hub, machine_id: &str, sha256: &str) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "0.2.87",
                "capabilities": {"buildPlatform": "darwin-arm64", "buildSha256": sha256}
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", std::time::Duration::from_secs(5))
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    ws
}

#[tokio::test]
async fn a_machine_shows_the_build_its_runner_said_it_is_on() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let kept = "c".repeat(64);
    db.store
        .insert_runner_build(&NewRunnerBuild {
            id: None,
            platform: "darwin-arm64".into(),
            version: "49529b23".into(),
            sha256: kept.clone(),
            size: 18_322_096,
        })
        .await
        .expect("a build the hub keeps");
    let _on_kept = connect_runner_on(&hub, "m-on-build", &kept).await;
    // A runner on a build the hub no longer keeps: no build to name.
    let _on_unknown = connect_runner_on(&hub, "m-old-build", &"d".repeat(64)).await;

    let one: Value = client
        .get(hub.url("/api/v1/machines/m-on-build"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET machine")
        .json()
        .await
        .expect("machine json");
    assert_eq!(one["machine"]["runnerVersion"], "0.2.87");
    assert_eq!(
        one["machine"]["runnerBuild"],
        json!({
            "id": one["machine"]["runnerBuild"]["id"],
            "platform": "darwin-arm64",
            "version": "49529b23",
            "sha256": kept
        })
    );

    let list: Value = client
        .get(hub.url("/api/v1/machines"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET machines")
        .json()
        .await
        .expect("machines json");
    let machines = list["machines"].as_array().expect("machines");
    let build_of = |id: &str| {
        machines
            .iter()
            .find(|machine| machine["id"] == id)
            .and_then(|machine| machine.get("runnerBuild"))
            .cloned()
    };
    assert_eq!(
        build_of("m-on-build")
            .as_ref()
            .and_then(|b| b["version"].as_str()),
        Some("49529b23")
    );
    assert_eq!(
        build_of("m-old-build"),
        None,
        "a build the hub keeps no longer is not named"
    );

    db.cleanup().await;
}

/// Two looks never send one runner to a build twice: a look that finds
/// another running stands aside, and the next look sends once.
#[tokio::test]
async fn a_look_that_finds_another_running_stands_aside() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let newest = "e".repeat(64);
    db.store
        .insert_runner_build(&NewRunnerBuild {
            id: None,
            platform: "darwin-arm64".into(),
            version: "test-newest".into(),
            sha256: newest.clone(),
            size: 18_322_096,
        })
        .await
        .expect("the newest build");
    let mut runner = connect_runner_on(&hub, "m-behind", &"f".repeat(64)).await;
    let wait = std::time::Duration::from_millis(400);

    // Another look is running: this one sends nothing.
    let held = hub.state.upgrade_look.lock().await;
    assert_eq!(
        berry_hub::runner_builds::bring_runners_to_builds(&hub.state).await,
        0
    );
    drop(held);
    let mut asked = false;
    while let Some(frame) = recv_json(&mut runner, wait).await {
        asked |= frame["method"] == "runner.upgrade";
    }
    assert!(!asked, "a look that stood aside sent nothing");

    // The next look sends the runner to the build, once.
    assert_eq!(
        berry_hub::runner_builds::bring_runners_to_builds(&hub.state).await,
        1
    );
    let frame = recv_until_method(
        &mut runner,
        "runner.upgrade",
        std::time::Duration::from_secs(5),
    )
    .await
    .expect("the runner is asked");
    assert_eq!(frame["params"]["sha256"], newest);
    assert!(
        hub.state.upgrade_look.try_lock().is_ok(),
        "the look released its hold"
    );

    db.cleanup().await;
}

/// `POST /api/v1/machines/{id}/upgrade-runner` without a mode is the
/// force-update-and-resume one: what a person who says "update the runner"
/// means. An explicit `idle` stays idle.
#[tokio::test]
async fn an_upgrade_without_a_mode_forces_and_resumes() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let newest = "a".repeat(64);
    db.store
        .insert_runner_build(&NewRunnerBuild {
            id: None,
            platform: "darwin-arm64".into(),
            version: "mode-test-newest".into(),
            sha256: newest.clone(),
            size: 18_322_096,
        })
        .await
        .expect("the newest build");
    let mut runner = connect_runner_on(&hub, "m-default-mode", &"b".repeat(64)).await;
    let client = Client::new();

    let ask = |body: Value| {
        let client = client.clone();
        let url = hub.url("/api/v1/machines/m-default-mode/upgrade-runner");
        async move {
            let response = client
                .post(url)
                .bearer_auth(CLIENT_TOKEN)
                .json(&body)
                .send()
                .await
                .expect("POST upgrade-runner")
                .json::<Value>()
                .await
                .expect("upgrade-runner json");
            response
        }
    };

    // No mode given: the runner is asked, and the answer says resume.
    let request = tokio::spawn(ask(json!({})));
    let frame = recv_until_method(
        &mut runner,
        "runner.upgrade",
        std::time::Duration::from_secs(5),
    )
    .await
    .expect("the runner is asked to upgrade");
    assert_eq!(frame["params"]["sha256"], newest);
    let id = frame["id"].clone();
    send_json(
        &mut runner,
        &json!({"id": id, "result": {"state": "staged"}}),
    )
    .await;
    let answer = request.await.expect("the upgrade request finished");
    assert_eq!(answer["ok"], true, "upgrade failed: {answer}");
    assert_eq!(answer["mode"], "resume");
    assert_eq!(answer["state"], "staged");

    // An explicit idle still asks the runner without forcing anything.
    let request = tokio::spawn(ask(json!({"mode": "idle"})));
    let frame = recv_until_method(
        &mut runner,
        "runner.upgrade",
        std::time::Duration::from_secs(5),
    )
    .await
    .expect("the runner is asked to upgrade");
    let id = frame["id"].clone();
    send_json(
        &mut runner,
        &json!({"id": id, "result": {"state": "staged"}}),
    )
    .await;
    let answer = request.await.expect("the idle upgrade request finished");
    assert_eq!(answer["ok"], true, "idle upgrade failed: {answer}");
    assert_eq!(answer["mode"], "idle");

    db.cleanup().await;
}

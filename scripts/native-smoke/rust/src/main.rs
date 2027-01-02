use mytuums_client::apis::{configuration::Configuration, games_api, me_api, posts_api, users_api, Error};

fn check(ok: bool, what: &str) {
    println!("{} {what}", if ok { "ok  " } else { "FAIL" });
    if !ok {
        std::process::exit(1);
    }
}

fn main() {
    let config = Configuration {
        base_path: std::env::args().nth(1).unwrap(),
        ..Configuration::default()
    };

    match games_api::api_v1_games_slug_get(&config, "missing", None) {
        Err(Error::ResponseError(response)) => {
            check(response.status.as_u16() == 404, "rust: status 404");
            let Some(games_api::ApiV1GamesSlugGetError::DefaultResponse(body)) = response.entity else {
                return check(false, "rust: a 404 has a typed body");
            };
            let error = body.error;
            check(error.code == "NOT_FOUND", "rust: code NOT_FOUND");
            check(error.message == "No such game", "rust: message");
            check(error.details.flatten().map(|d| d.to_string()).as_deref() == Some(r#"{"slug":"missing"}"#), "rust: details");
        }
        _ => check(false, "rust: a 404 is a ResponseError"),
    }

    match games_api::api_v1_games_slug_get(&config, "future", None) {
        Err(Error::ResponseError(response)) => match response.entity {
            Some(games_api::ApiV1GamesSlugGetError::DefaultResponse(body)) => {
                check(body.error.code == "SOME_FUTURE_CODE", "rust: unknown code decodes as its string")
            }
            _ => check(false, "rust: an unknown-code 404 has a typed body"),
        },
        _ => check(false, "rust: an unknown-code 404 is a ResponseError"),
    }

    let dir = std::env::temp_dir().join(format!("smoke-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (original, display) = (dir.join("original.png"), dir.join("display.jpg"));
    std::fs::write(&original, [0x89, 0x50, 0x4E, 0x47]).unwrap();
    std::fs::write(&display, [0xFF, 0xD8, 0xFF]).unwrap();
    let stored = users_api::api_v1_me_images_kind_put(&config, "avatar", original, display).unwrap();
    check(stored.original_url == "image/png", "rust: original part is image/png");
    check(stored.url == "image/jpeg", "rust: display part is image/jpeg");

    let me = me_api::api_v1_me_get(&config).unwrap();
    check(
        me.username.is_none() && me.ban_expires.is_none() && me.is_private.is_none(),
        "rust: an account's null fields decode",
    );

    let post = posts_api::create_post(&config, "hello", None, None, None, None, None, None, None).unwrap();
    check(
        post.content == "hello" && post.parent_id.is_none() && post.video_id.is_none(),
        "rust: a post without optional parts",
    );
    let card = &post.match_card.as_ref().unwrap().card;
    check(
        card.unit.as_ref().unwrap().name == "Ahri" && card.placement.is_none(),
        "rust: the match a post shows",
    );
    let cs2 = &post.cs2_match_card.as_ref().unwrap().card;
    check(cs2.map == "de_mirage" && cs2.adr.is_none(), "rust: the CS2 match a post shows");
    let dota2 = &post.dota2_match_card.as_ref().unwrap().card;
    check(dota2.hero.name == "Keeper of the Light" && dota2.game_mode == 99, "rust: the Dota 2 match a post shows");
    let steam = post.steam_game_card.as_ref().unwrap();
    check(
        steam.name == "Half-Life" && steam.achievements.is_none() && steam.game.is_none(),
        "rust: the Steam game a post shows",
    );
    let reply = posts_api::create_post(&config, "reply", Some(&post.id), None, None, None, None, None, None).unwrap();
    check(reply.parent_id.as_ref() == Some(&post.id), "rust: an id goes back as the server wrote it");
}

import java.io.File
import kotlin.system.exitProcess
import org.openapitools.client.apis.GamesApi
import org.openapitools.client.apis.MeApi
import org.openapitools.client.apis.PostsApi
import org.openapitools.client.apis.UsersApi
import org.openapitools.client.infrastructure.ClientError
import org.openapitools.client.infrastructure.ClientException
import org.openapitools.client.infrastructure.Serializer
import org.openapitools.client.models.ApiV1GamesGet400Response

fun check(ok: Boolean, what: String) {
    println((if (ok) "ok   " else "FAIL ") + what)
    if (!ok) exitProcess(1)
}

fun main(args: Array<String>) {
    val base = args[0]
    try {
        GamesApi(base).apiV1GamesSlugGet("missing")
        check(false, "kotlin: a 404 throws")
    } catch (e: ClientException) {
        val body = Serializer.gson.fromJson((e.response as ClientError<*>).body as String, ApiV1GamesGet400Response::class.java).error
        check(e.statusCode == 404, "kotlin: status 404")
        check(body.code == "NOT_FOUND", "kotlin: code NOT_FOUND")
        check(body.message == "No such game", "kotlin: message")
        check(body.details.toString() == "{slug=missing}", "kotlin: details")
    }

    try {
        GamesApi(base).apiV1GamesSlugGet("future")
        check(false, "kotlin: an unknown-code 404 throws")
    } catch (e: ClientException) {
        val body = Serializer.gson.fromJson((e.response as ClientError<*>).body as String, ApiV1GamesGet400Response::class.java).error
        check(body.code == "SOME_FUTURE_CODE", "kotlin: unknown code decodes as its string")
    }

    val dir = kotlin.io.path.createTempDirectory().toFile()
    val original = File(dir, "original.png").apply { writeBytes(byteArrayOf(-119, 80, 78, 71)) }
    val display = File(dir, "display.jpg").apply { writeBytes(byteArrayOf(-1, -40, -1)) }
    val stored = UsersApi(base).apiV1MeImagesKindPut(UsersApi.KindApiV1MeImagesKindPut.AVATAR, original, display)
    check(stored.originalUrl == "image/png", "kotlin: original part is image/png")
    check(stored.url == "image/jpeg", "kotlin: display part is image/jpeg")

    val me = MeApi(base).apiV1MeGet()
    check(me.username == null && me.banExpires == null && me.isPrivate == null, "kotlin: an account's null fields decode")

    val post = PostsApi(base).createPost("hello")
    check(post.content == "hello" && post.parentId == null && post.videoId == null, "kotlin: a post without optional parts")
    val card = post.matchCard?.card
    check(card?.unit?.name == "Ahri" && card.placement == null, "kotlin: the match a post shows")
    val cs2 = post.cs2MatchCard?.card
    check(cs2?.map == "de_mirage" && cs2.adr == null, "kotlin: the CS2 match a post shows")
    val dota2 = post.dota2MatchCard?.card
    check(dota2?.hero?.name == "Keeper of the Light" && dota2.gameMode == 99, "kotlin: the Dota 2 match a post shows")
    val steam = post.steamGameCard
    check(steam?.name == "Half-Life" && steam.achievements == null && steam.game == null, "kotlin: the Steam game a post shows")
    val reply = PostsApi(base).createPost("reply", parentId = post.id)
    check(reply.parentId == post.id, "kotlin: an id goes back as the server wrote it")
}

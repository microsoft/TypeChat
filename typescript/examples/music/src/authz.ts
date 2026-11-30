import open from "open";
import chalk from "chalk";
import express from "express";
import dotenv from "dotenv";
import { readFileSync } from "fs";
import path from "path";

dotenv.config({ path: path.join(__dirname, "../../../.env") });

import { Server } from "http";
type AuthzHandlerFn = (token: string | undefined) => void;
type AuthzHandler = AuthzHandlerFn | undefined;
type AuthzServer = Server | undefined;

const scope = [
    "user-read-private",
    "playlist-read-collaborative",
    "playlist-modify-private",
    "playlist-read-private",
    "playlist-modify-public",
    "streaming",
    "user-library-read",
    "user-top-read",
    "user-read-playback-state",
    "user-modify-playback-state",
    "user-read-recently-played",
    "user-read-currently-playing",
    "user-library-modify",
    "ugc-image-upload",
].join("%20");

const baseClientId = process.env.SPOTIFY_APP_CLI;
const defaultPort = process.env.SPOTIFY_APP_PORT;
const loopbackHost = "127.0.0.1";
export class Authzor {
    url: string;
    app: express.Express;
    handler: AuthzHandler;
    server: AuthzServer;
    private callbackHtml?: string;

    constructor(
        public port = defaultPort,
        public showDialog = false,
        public clientId = baseClientId
    ) {
        const redirectUri = `http://${loopbackHost}:${port}/callback`;

        this.url =
            "https://accounts.spotify.com/authorize" +
            "?client_id=" +
            clientId +
            "&response_type=token" +
            "&scope=" +
            scope +
            "&show_dialog=" +
            showDialog +
            "&redirect_uri=" +
            redirectUri;

        this.app = express();

        this.app.get("/callback", (req, res) => {
            res.set("Cache-Control", "no-store");
            const html = this.callbackHtml;
            if (html === undefined) {
                res.status(410).send("This Spotify login callback has already been used.");
                return;
            }
            this.callbackHtml = undefined;
            if (req.query.error !== undefined) {
                res.status(400).send("Spotify authorization failed. You can close this window.");
                this.finish(undefined);
                return;
            }
            res.type("html").send(html);
        });

        this.app.get("/token", (req, res) => {
            const token = req.query.access_token;
            if (typeof token !== "string" || !token) {
                res.status(400).send("Missing Spotify access token.");
                this.finish(undefined);
                return;
            }
            res.sendStatus(200);
            this.finish(token);
        });
    }

    authorize(connect: boolean, handler: AuthzHandlerFn) {
        if (this.clientId && connect) {
            const port = Number(this.port);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
                throw new Error("Set SPOTIFY_APP_PORT to a TCP port between 1 and 65535.");
            }
            this.callbackHtml = readFileSync(path.join(__dirname, "callback.html"), "utf8");
            this.handler = handler;
            this.server = this.app.listen(port, loopbackHost, () => {
                if (this.showDialog) {
                    console.log(
                        chalk.blue(
                            "Opening the Spotify Login Dialog in your browser..."
                        )
                    );
                }
                open(this.url, { wait: false });
            });
        } else {
            handler(undefined);
        }
    }

    private finish(token: string | undefined) {
        const handler = this.handler;
        this.handler = undefined;
        this.close();
        handler?.(token);
    }

    close() {
        if (this.server) {
            this.server.close();
        }
    }
}

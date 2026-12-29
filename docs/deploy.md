# Deploying on Dokploy

You need a server with Dokploy, a domain, and this repository on GitHub or another Git host. Prefer an x86-64 server (Intel Haswell, AMD Zen or newer). arm64 works too, but Blood's crypto is less tested there.

## First deploy

Newer versions of Dokploy have some of these tabs inside **Settings**: **Domains** is under **Networking** there.

1. **Push the repository.** On GitHub, make an empty repository, then:

       git remote add origin git@github.com:YOU/bloody-guitars.git
       git push -u origin main

2. **Point the domain at the server** with an A record, such as `guitars.example.com`. Do this first, so that Traefik can get a certificate. The free `sslip.io` domains don't support HTTPS, so they won't do.

3. **Create the service.** In a Dokploy project, create a **Compose** service of type **Docker Compose**. Not Stack, which can't build images. In the **General** tab, under **Provider**, choose the repository and the branch `main`, with compose path `./docker-compose.yml`.

4. **Set the upload password.** Make one with `openssl rand -hex 24`, and add it in the **Environment** tab, with **Create Environment File** on:

       UPLOAD_PASSWORD=the-long-random-password

   Sharing a song asks for it, and so does opening a room with a song that isn't public yet. Playing, finding songs and joining rooms don't. Give it to the people who may share songs. The server doesn't limit guesses, so don't use a short one.

5. **Add the domain** in the **Domains** tab, with **Add Domain**: service `game`, your domain, container port `8080`, HTTPS on, certificate from Let's Encrypt.

6. **Deploy.** The first build downloads Blood and compiles the game, so it takes longer than later ones. Compiling needs about 500 MB of free memory.

7. **Check it.** `https://guitars.example.com/api/hello` should show `"ok":true` and `"locked":true`. Then open the game, share a song, and look for it with **Find songs** in a private window. Redeploy once and check that the song is still there.

## Settings

Set these under **Environment**, then redeploy.

| Setting | Default | What it does |
|---|---|---|
| `UPLOAD_PASSWORD` | must be set | Password for sharing songs |
| `MAX_SONG_MB` | 40 | Largest song, up to 200 |
| `MAX_STORE_MB` | 2000 | Room for all shared songs together |

## Back up the songs

Shared songs and leaderboards are in the volume `songs`. In the **Volume Backups** tab, add a daily backup of it. Dokploy sends it to S3 storage, which you set up once for your account. **Stop service during backup** is safer, but it closes all rooms, so pick a quiet hour.

## Update

Push to `main` and press **Deploy**, or turn on **Autodeploy**. The songs stay. Rooms live in memory, so each deploy closes the open ones. For the same reason, run only one copy.

## Take a song down

1. Find the full id: the game shows its first six characters after the title. Open `/api/songs?q=2a5b8b` on your site with those.
2. Under **Containers**, open a **Terminal** and delete the song's files, with the full id:

       rm /data/2a5b8b...*

3. Restart the container.

## If something goes wrong

- **The deploy stops with "Set UPLOAD_PASSWORD":** step 4 is missing.
- **The build fails with "pkg: /usr/bin/git failed":** the server's connection to GitHub was too slow or dropped. Deploy again; the steps that worked aren't repeated.
- **404 or Bad Gateway:** check the domain's service and port, and redeploy. Domains only take effect on a deploy.
- **No certificate:** the domain doesn't point at the server yet, or ports 80 and 443 are closed.
- **Large songs fail to upload:** Traefik cuts off uploads that take over 60 seconds. In Dokploy's Traefik settings, in `traefik.yml`, add this to the `websecure` entry point, keep what is already there, and restart Traefik:

      entryPoints:
        websecure:
          transport:
            respondingTimeouts:
              readTimeout: 600s

  This applies to every site on the server.

## Why the compose file has no `ports:`

You don't need to do anything here; this only explains why it's missing.

Visitors reach Traefik first, the part of Dokploy that handles `https://`. Traefik passes their requests to the game inside the server. The game itself only speaks plain, unencrypted HTTP.

`ports:` would open the game directly to the internet, at `http://your-server:8080`. Anyone using that address would skip Traefik, and their upload password would travel unencrypted.

## Try it on your own computer

    docker build -t bloody-guitars .
    docker run --rm -p 127.0.0.1:8080:8080 bloody-guitars

Then open http://localhost:8080. Songs shared here are gone when you stop it.

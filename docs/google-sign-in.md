# Set up Google sign-in

Honeycomb needs a Google client before anyone can sign in. One client works for every copy of the app. Until it is added, Honeycomb works without accounts.

## Create the client

1. Open the [Google Cloud console](https://console.cloud.google.com/auth/clients) and create a project, for example "Honeycomb".
2. Fill in the consent screen: app name, support email, and **External** as the audience.
3. Choose **Create client**, then the type **Desktop app**. Other types do not work.
4. Download the JSON file.

## Add it to Honeycomb

1. Put the downloaded file in the repository's main folder, next to `package.json`. Keep its name or call it `google-client.json`. Git ignores both.
2. Run `npm run build` and start Honeycomb.

The app now asks people to sign in or continue without an account.

## Before you release it

- Under **Audience**, publish the app. Honeycomb only asks for `openid`, `email` and `profile`, which Google does not require a review for. Showing a logo on Google's page does need one.
- A desktop app cannot keep a secret: anyone can read the client file inside an installed copy. PKCE protects the sign-in instead. Keep the file out of Git anyway, because leaked clients can be used to imitate Honeycomb.
- The release workflow builds from Git, so it has no client file. Save the file's contents as a repository secret and write it to `google-client.json` before the build step.

## What signing in does

It decides which data folder opens on this computer. It does not copy data to other computers: that would need a server, which Honeycomb does not have. See the [privacy policy](privacy-policy.md).

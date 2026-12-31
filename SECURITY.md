# Security

## Report a vulnerability

Please do not open a public issue. On GitHub, open the **Security** tab of this repository and choose
**Report a vulnerability**: only the maintainer sees the report.

Tell what an attacker could do, how to reproduce it, and the version (the commit) you tried. Leave out real passwords,
API keys and addresses of your network.

One person maintains this project in their free time: there is no guaranteed answer time and no reward. Fixes go to the
latest version of `main`, the only one supported.

## What matters most here

- Reading or changing anything without the right login or role.
- Giving a command to a Lemonade server without an administrator's confirmation.
- Leaking API keys, passwords, sessions or the first user's code.
- Making the console send requests that its administrator did not ask for.

Flaws in Lemonade itself go to [its own project](https://github.com/lemonade-sdk/lemonade).

## Run it safely

Turn on HTTPS before you open the console to a network, and do not put it on the public Internet. See
[Users and login](docs/guide.md#users-and-login) and [HTTPS](docs/guide.md#https).

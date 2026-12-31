# 0166. The Mac runs its own certificate authority, with the key in Keychain

Date: 2026-12-31

## Status

Accepted

## Context

A phone on the local network can drive the whole app, so what it sends has to be encrypted, and it has to know that it reached this Mac. Chrome on Android opens an HTTPS page without a warning only when it trusts the certificate. No public authority signs a `.local` name.

A certificate the phone accepts by hand covers one certificate, and the person would do it again at each renewal. A public domain name that points at the Mac's private address needs a domain, and a service that renews its certificate.

## Decision

The Mac is its own certificate authority. The person installs the authority's certificate on the phone once.

The authority's key is kept in the Mac's Keychain, in one item with its certificate, and is never written to a file. The build that saved the item reads it without a prompt. When Keychain refuses, phone access does not start and says why. A new authority is never made in its place.

The authority's certificate allows only this Mac's `.local` name and the private IPv4 ranges. The server's certificate is signed in memory at each start and lasts 90 days. It is signed again after 60 days, or when the Mac's addresses change.

A Mac that is renamed no longer fits its authority. The addresses go on working, and the setup sheet offers a new certificate. The person makes that choice, because every phone then has to install it.

## Consequences

After an update, macOS asks for the login password before the new build may read the key. The app is signed with a certificate of its own and has no Apple team, and for such an app macOS ties a Keychain item to one exact build. The person chose this over two ways without a prompt. Saving the key through macOS's `security` tool would let any program in the account read it. Throwing the key away after signing one long-lived certificate would mean installing a new one when the Mac's name changes. Until the person answers, phones can't connect.

Someone who takes the key from Keychain could imitate a site to the phone if the phone's browser does not apply the certificate's limits. The tests check the limits with the verifier rustls uses. Chrome on Android is tried on a real phone before commands can be run from one.

Removing the certificate in Android's settings ends the trust.

The app depends on rcgen and security-framework. rcgen signs with aws-lc, which the app already used for TLS.

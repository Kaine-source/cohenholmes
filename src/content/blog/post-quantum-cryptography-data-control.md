---
title: "What is post-quantum cryptography, and what actually needs to change?"
description: "What quantum computers could change about encryption and digital signatures, why AI and Bitcoin are in the headlines, and where I'd start."
pubDate: 2026-12-10
author: "Kaine Cohen"
tags: ["Security", "Cryptography"]
draft: false
---

A trade secret sent to a supplier today might still matter in 20 years. Before I ask whether the connection needs a quantum-safe upgrade, I want to know who has a copy, where it ended up, and how long it needs to stay confidential. None of those questions need a quantum computer to be worth asking.

## What is post-quantum cryptography?

Post-quantum cryptography, or PQC, is a set of cryptographic methods designed to resist attacks from future quantum computers. They run on the computers we already use. A sufficiently capable quantum computer could undermine public-key methods such as RSA and elliptic-curve cryptography. That matters for two different jobs: agreeing on a secret key over a network, and signing something so someone else can check that it’s genuine.

[NIST finalised three standards in 2024](https://www.nist.gov/news-events/news/2024/08/announcing-approval-three-federal-information-processing-standards-fips): ML-KEM for establishing a shared secret, and ML-DSA and SLH-DSA for digital signatures. Think of setting up an encrypted connection versus checking that a software update really came from its publisher. Both need a migration plan, but the risks are different.

## Why are AI companies and Bitcoin in the headlines?

Anthropic published frontier-AI-assisted research that advanced the theory behind attacks on lattice-based cryptography. The [UK's National Cyber Security Centre](https://www.ncsc.gov.uk/news/ncsc-statement-on-recent-post-quantum-cryptography-research) said the work did not threaten deployed ML-KEM or ML-DSA and did not change its migration advice. Separately, a [joint statement from technology companies](https://blog.google/innovation-and-ai/technology/safety-security/post-quantum-cryptography-statement/) called for moving faster on migration. A call to prepare isn’t evidence that the standards were broken.

Bitcoin is a useful example of the signature problem. The ledger is public; the signature proves that someone is authorised to spend. [BIP 360](https://github.com/bitcoin/bips/blob/master/bip-0360.mediawiki) is a draft proposal for one part of that transition. It isn’t a deployed fix or a complete switch to post-quantum signatures.

## Start with the data, then follow the cryptography

If someone records vulnerable encrypted traffic today, switching algorithms next year won’t change the copy they already took. That's the idea behind “harvest now, decrypt later”. How much it matters depends on how long the information needs to stay secret. Keeping a record for seven years and needing it to stay confidential for 20 are two different questions. And stronger cryptography won’t close a sharing link you left open.

![Before migration, the connection uses vulnerable public-key algorithms. After migration, post-quantum key establishment protects new traffic but cannot protect a copy already captured.](/blog/diagrams/pqc-before-after.svg)

If I were starting tomorrow, I’d pick one service that handles sensitive information and ask:

1. **What needs to stay confidential, and for how long?** Follow the copies into exports, backups and suppliers’ systems as well as the primary application.
2. **Where does the service depend on public-key cryptography?** Look at connections as well as signing and certificate infrastructure. Record who owns each dependency.
3. **Can we change it without breaking the service?** Ask what can be upgraded in place, what depends on a supplier and how you’ll check that the change worked.

The [NCSC's UK roadmap](https://www.ncsc.gov.uk/guidance/pqc-migration-timelines) calls for discovery and initial planning by 2028, high-priority migrations by 2031, and completion by 2035. Start with the service you’d least want to explain after a breach. If you can say what it protects, where the copies go and how you’d replace the cryptography, you have the start of a migration plan.

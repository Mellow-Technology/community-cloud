//! @file
//! An organization's people: the groups in Authentik for its roles, who
//! is in each, and invitations for whoever has no account yet.
//!
//! The list in the Organization is all there is to it. A group holds
//! who's listed with its role and nobody else, so someone added to one
//! by hand is taken out again, and reading the list is enough to know
//! who gets in.
//!
//! People are known by email address, because that's what an
//! administrator has to go on before someone has an account. Authentik
//! lets two accounts share one, and then nobody is let in: guessing
//! could give a customer's namespaces to the wrong person.
//!
//! An invitation is sent once. One that ran out isn't sent again by
//! itself, nor is one sent to somebody who had an account and no longer
//! does: both would go on emailing people who've said no, or left.
//! Taking them off the list and putting them back asks again.
//!
//! Taking away comes before letting in, and needs less to go right: a
//! group that can't be made, or an address that can't be used, doesn't
//! hold it up.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use k8s_openapi::apimachinery::pkg::apis::meta::v1::Time;
use k8s_openapi::jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::authentik::{Authentik, Group, Invitation, Person};
use super::objects;
use super::{MemberState, OrganizationMember, OrganizationMemberStatus, Role};
use crate::error::{Error, Result};
use crate::mailer::client::Mailer;
use crate::mailer::message::{self, Message};

// How long an invitation can be used for: past a weekend and a few days
// off, and not so long that one found in an old mailbox still works
const INVITATION_LASTS: SignedDuration = SignedDuration::from_hours(7 * 24);

// The most Authentik takes for a username, which the address becomes
const MAX_EMAIL: usize = 150;

/// What came of it.
#[derive(Default)]
pub struct Report {
    pub members: Vec<OrganizationMemberStatus>,
    /// What a person has to put right
    pub problems: Vec<String>,
    /// Whose invitation couldn't be emailed, and why
    pub unsent: Vec<String>,
}

/// Someone on the list: the one role they have, or why they can't have
/// any.
#[derive(Debug, PartialEq)]
struct Listed {
    email: String,
    role: Role,
    refused: Option<String>,
}

/// The list as it's meant: each address once, in lower case.
fn listed(members: &[OrganizationMember]) -> Vec<Listed> {
    let mut by_email: BTreeMap<String, Vec<Role>> = BTreeMap::new();
    for member in members {
        let roles = by_email.entry(member.email.trim().to_lowercase()).or_default();
        if !roles.contains(&member.role) {
            roles.push(member.role);
        }
    }
    by_email
        .into_iter()
        .map(|(email, roles)| {
            let refused = if !is_email(&email) {
                Some("it isn't an email address".to_string())
            } else if roles.len() > 1 {
                // Neither is a safe guess: one may be the mistake
                let roles: Vec<&str> = roles.iter().map(|role| role.as_str()).collect();
                Some(format!("it's listed as {}, and can only be one", roles.join(" and ")))
            } else {
                None
            };
            Listed {
                email,
                role: roles[0],
                refused,
            }
        })
        .collect()
}

/// Whether something could be an address. Only an email says whether it
/// is one; this catches a name put where an address goes.
fn is_email(text: &str) -> bool {
    let shaped = text
        .split_once('@')
        .is_some_and(|(user, host)| !user.is_empty() && !host.is_empty() && !host.contains('@'));
    shaped && text.len() <= MAX_EMAIL && !text.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// What an invitation is called. Only letters, digits and hyphens are
/// allowed, so the address is hashed.
fn invitation_name(organization: &str, email: &str) -> String {
    let hash = Sha256::digest(email.as_bytes());
    let short: String = hash.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
    format!("{organization}-{short}")
}

/// What an invitation says. The join flow reads the group and the
/// address (k8s/operators/cirrus/Cirrus.blueprint.yaml); the rest is for
/// finding it again, and for knowing whether it was sent.
fn invitation_says(organization: &str, person: &Listed, sent: bool) -> Value {
    json!({
        "organization": organization,
        "group": objects::group(organization, person.role),
        "email": person.email,
        "sent": sent,
    })
}

/// What a group says about itself, for applications to go by.
fn attributes(organization: &str, role: Role) -> Value {
    json!({ "organization": organization, "role": role.as_str() })
}

/// A group's attributes with Cirrus's put right, or nothing when they
/// are. Any others are left: an administrator may have added them.
fn corrected(now: &Value, wanted: &Value) -> Option<Value> {
    let mut merged = now.as_object().cloned().unwrap_or_default();
    for (key, value) in wanted.as_object().into_iter().flatten() {
        merged.insert(key.clone(), value.clone());
    }
    let merged = Value::Object(merged);
    (merged != *now).then_some(merged)
}

/// What to do about someone with no account.
#[derive(Debug, PartialEq)]
enum Step {
    /// Make an invitation and send it
    Invite,
    /// One was made and not sent, when something went wrong in between
    Send,
    /// One is waiting for them, until then
    Wait(Option<Timestamp>),
    Lapsed(Option<Timestamp>),
    Gone,
}

fn step(invitation: Option<&Invitation>, before: Option<&OrganizationMemberStatus>, now: Timestamp) -> Step {
    if let Some(invitation) = invitation {
        return match invitation.expires {
            Some(expires) if expires <= now => Step::Lapsed(Some(expires)),
            _ if !invitation.is_sent() => Step::Send,
            expires => Step::Wait(expires),
        };
    }
    let until = before
        .and_then(|before| before.invited_until.as_ref())
        .map(|time| time.0);
    match before.map(|before| before.state) {
        None | Some(MemberState::Refused) => Step::Invite,
        // Authentik deletes one that ran out, and an administrator may
        // delete one that hasn't
        Some(MemberState::Invited | MemberState::Lapsed) => Step::Lapsed(until),
        Some(MemberState::Joined | MemberState::Gone) => Step::Gone,
        // Ran out, or was taken away, before they ever had it
        Some(MemberState::Unsent) => Step::Invite,
    }
}

/// How invitations go out.
pub struct Post<'a> {
    /// Without one, Authentik sends them
    mailer: Option<&'a Mailer>,
    /// What people call the organization
    title: &'a str,
    /// Why none can be sent, once one has found that out: waiting on a
    /// mail server that isn't there, once for each person, would hold up
    /// the organization's limits
    down: OnceLock<String>,
}

impl<'a> Post<'a> {
    pub fn new(mailer: Option<&'a Mailer>, title: &'a str) -> Self {
        Self {
            mailer,
            title,
            down: OnceLock::new(),
        }
    }
    /// Email an invitation. The mailer not taking it is an answer; it's
    /// about one person, and the others are still seen to.
    async fn send(
        &self,
        authentik: &Authentik,
        person: &Listed,
        invitation: &Invitation,
        until: Timestamp,
    ) -> Result<std::result::Result<(), String>> {
        let Some(mailer) = self.mailer else {
            return authentik.email_invitation(invitation, &person.email).await.map(Ok);
        };
        if let Some(why) = self.down.get() {
            return Ok(Err(why.clone()));
        }
        let link = authentik
            .join_link(invitation)
            .ok_or_else(|| Error::Config("Authentik's public address isn't known".to_string()))?;
        let message = Message::Invitation(message::Invitation {
            organization: self.title.to_string(),
            role: person.role,
            link,
            expires: invitation.expires.unwrap_or(until),
        });
        match mailer.send(&person.email, message).await {
            Ok(()) => Ok(Ok(())),
            Err(Error::Mailer(why)) => Ok(Err(why)),
            Err(Error::MailerDown(why)) => Ok(Err(self.down.get_or_init(|| why).clone())),
            Err(error) => Err(error),
        }
    }
}

/// Bring Authentik in line with the list.
///
/// `before` is where everyone was last time. With `open` false, people
/// are only taken away: the rest of the organization isn't in order.
pub async fn sync(
    authentik: &Authentik,
    organization: &str,
    members: &[OrganizationMember],
    before: &[OrganizationMemberStatus],
    open: bool,
    post: &Post<'_>,
    now: Timestamp,
) -> Result<Report> {
    let listed = listed(members);
    let mut report = Report::default();

    // Invitations first, so nobody joins through one while the groups
    // are being looked at
    let mut invitations: BTreeMap<String, Invitation> = BTreeMap::new();
    for invitation in authentik.invitations(organization).await? {
        let email = invitation.says("email").to_string();
        let wanted = listed.iter().any(|each| each.email == email && each.refused.is_none());
        // One that ran out before it could be sent was never theirs to
        // use in time
        let unused = !invitation.is_sent() && invitation.expires.is_some_and(|expires| expires <= now);
        if wanted && !unused && !invitations.contains_key(&email) {
            invitations.insert(email, invitation);
        } else {
            authentik.delete_invitation(&invitation).await?;
        }
    }

    let mut groups: BTreeMap<Role, Group> = BTreeMap::new();
    for role in Role::ALL {
        let name = objects::group(organization, role);
        let attributes = attributes(organization, role);
        match authentik.group(&name).await? {
            Some(group) => {
                if let Some(corrected) = corrected(&group.attributes, &attributes) {
                    authentik.set_attributes(&group, &corrected).await?;
                }
                groups.insert(role, group);
            }
            None if !open => {}
            None => match authentik.make_group(&name, &attributes).await? {
                Some(group) => {
                    tracing::info!(organization, group = name, "made a group in Authentik");
                    groups.insert(role, group);
                }
                None => report.problems.push(format!(
                    "Authentik has a group called {name} that Cirrus didn't make, so it can't be used: delete it, or rename it"
                )),
            },
        }
    }

    // Who isn't listed at all goes before anyone is looked up
    for group in groups.values() {
        for person in group.people() {
            let email = person.email.trim().to_lowercase();
            if !listed.iter().any(|each| each.email == email && each.refused.is_none()) {
                tracing::info!(
                    organization,
                    group = group.name,
                    person = person.pk,
                    "taking someone out"
                );
                authentik.remove(group, person.pk).await?;
            }
        }
    }

    let mut held = 0;
    for person in &listed {
        let last = before.iter().find(|each| each.email == person.email);
        let state = if let Some(why) = &person.refused {
            Some((MemberState::Refused, None, Some(why.clone())))
        } else {
            place(
                authentik,
                organization,
                person,
                &groups,
                invitations.get(&person.email),
                last,
                open,
                post,
                now,
            )
            .await?
        };
        let Some((state, until, message)) = state else {
            // Nothing new while the organization isn't in order
            report.members.extend(last.cloned());
            held += 1;
            continue;
        };
        if state == MemberState::Refused {
            report
                .problems
                .push(format!("{}: {}", person.email, message.as_deref().unwrap_or_default()));
        }
        if state == MemberState::Unsent {
            report
                .unsent
                .push(format!("{}: {}", person.email, message.as_deref().unwrap_or_default()));
        }
        report.members.push(OrganizationMemberStatus {
            email: person.email.clone(),
            role: person.role,
            state,
            invited_until: until.map(Time),
            message,
        });
    }
    if held > 0 {
        report.problems.push(format!(
            "{held} more to let in or invite, once the rest of the organization is in order"
        ));
    }
    Ok(report)
}

type Placed = (MemberState, Option<Timestamp>, Option<String>);

/// Put one person where they belong: in their group and no other, or
/// invited to it.
#[allow(clippy::too_many_arguments)]
async fn place(
    authentik: &Authentik,
    organization: &str,
    person: &Listed,
    groups: &BTreeMap<Role, Group>,
    invitation: Option<&Invitation>,
    before: Option<&OrganizationMemberStatus>,
    open: bool,
    post: &Post<'_>,
    now: Timestamp,
) -> Result<Option<Placed>> {
    let accounts = authentik.people(&person.email).await?;
    let holds = |group: &Group, account: &Person| group.people().iter().any(|each| each.pk == account.pk);
    let account = match accounts.as_slice() {
        [] => None,
        [account] => Some(account),
        several => {
            for group in groups.values() {
                for account in several.iter().filter(|account| holds(group, account)) {
                    authentik.remove(group, account.pk).await?;
                }
            }
            let why = format!(
                "{} accounts in Authentik have this address, so it can't say whose it is",
                several.len()
            );
            return Ok(Some((MemberState::Refused, None, Some(why))));
        }
    };

    if let Some(account) = account {
        // Their role's first, so a change of role doesn't shut them out
        // in between
        let joined = match groups.get(&person.role) {
            Some(group) if holds(group, account) => true,
            Some(group) if open => {
                authentik.add(group, account.pk).await?;
                true
            }
            _ => false,
        };
        for (_, group) in groups.iter().filter(|(role, _)| **role != person.role) {
            if holds(group, account) {
                authentik.remove(group, account.pk).await?;
            }
        }
        if let Some(invitation) = invitation {
            authentik.delete_invitation(invitation).await?;
        }
        return Ok(if joined {
            Some((MemberState::Joined, None, None))
        } else if open {
            let why = format!("there's no group for the role {}", person.role.as_str());
            Some((MemberState::Refused, None, Some(why)))
        } else {
            None
        });
    }

    let says = |sent| invitation_says(organization, person, sent);
    if let Some(invitation) = invitation
        && invitation.says("group") != objects::group(organization, person.role)
    {
        // Their role changed before they joined
        authentik
            .change_invitation(invitation, &says(invitation.is_sent()))
            .await?;
    }
    let until = now + INVITATION_LASTS;
    let step = step(invitation, before, now);
    if matches!(step, Step::Invite | Step::Send) {
        if !open {
            return Ok(None);
        }
        if !authentik.can_invite() {
            let why = "they've no account, and Cirrus doesn't know Authentik's public address to invite them to one: set CIRRUS_AUTHENTIK_PUBLIC_URL";
            return Ok(Some((MemberState::Refused, None, Some(why.to_string()))));
        }
        if !groups.contains_key(&person.role) {
            let why = format!("there's no group for the role {}", person.role.as_str());
            return Ok(Some((MemberState::Refused, None, Some(why))));
        }
    }
    Ok(Some(match step {
        Step::Invite | Step::Send => {
            let made;
            let invitation = match invitation {
                Some(invitation) => invitation,
                None => {
                    let name = invitation_name(organization, &person.email);
                    made = authentik.make_invitation(&name, until, &says(false)).await?;
                    &made
                }
            };
            if let Err(why) = post.send(authentik, person, invitation, until).await? {
                let why = format!("their invitation couldn't be emailed, and is tried again every few minutes: {why}");
                return Ok(Some((MemberState::Unsent, invitation.expires.or(Some(until)), Some(why))));
            }
            authentik.change_invitation(invitation, &says(true)).await?;
            tracing::info!(organization, role = person.role.as_str(), "invited someone");
            (MemberState::Invited, invitation.expires.or(Some(until)), None)
        }
        Step::Wait(until) => (MemberState::Invited, until, None),
        Step::Lapsed(until) => (
            MemberState::Lapsed,
            until,
            Some("their invitation wasn't used in time, or was withdrawn; take them off the list and put them back to send another".to_string()),
        ),
        Step::Gone => (
            MemberState::Gone,
            None,
            Some("they were in, and no account has this address any more; take them off the list, and put them back to invite them again".to_string()),
        ),
    }))
}

/// Take an organization out of Authentik: its invitations, then its
/// groups, and with them everyone's membership. Their accounts stay;
/// they may be in another organization.
pub async fn remove(authentik: &Authentik, organization: &str) -> Result<()> {
    for invitation in authentik.invitations(organization).await? {
        authentik.delete_invitation(&invitation).await?;
    }
    for role in Role::ALL {
        if let Some(group) = authentik.group(&objects::group(organization, role)).await? {
            authentik.delete_group(&group).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn member(email: &str, role: Role) -> OrganizationMember {
        OrganizationMember {
            email: email.into(),
            role,
        }
    }

    fn at(text: &str) -> Timestamp {
        text.parse().unwrap()
    }

    fn was(state: MemberState) -> OrganizationMemberStatus {
        OrganizationMemberStatus {
            email: "ana@acme.example".into(),
            role: Role::Member,
            state,
            invited_until: None,
            message: None,
        }
    }

    fn invitation(expires: &str, sent: bool) -> Invitation {
        serde_json::from_value(json!({ "pk": "one", "expires": expires, "fixed_data": { "sent": sent } })).unwrap()
    }

    #[test]
    fn an_address_counts_once_whatever_its_capitals() {
        let all = listed(&[
            member("Ana@Acme.example", Role::Owner),
            member(" ana@acme.example", Role::Owner),
        ]);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].email, "ana@acme.example");
        assert_eq!(all[0].refused, None);
    }

    #[test]
    fn two_roles_are_neither() {
        let all = listed(&[
            member("ana@acme.example", Role::Owner),
            member("ANA@acme.example", Role::Viewer),
        ]);
        assert_eq!(all.len(), 1);
        assert!(all[0].refused.as_ref().unwrap().contains("owner and viewer"));
    }

    #[test]
    fn a_name_is_not_an_address() {
        for bad in ["", "ana", "@acme.example", "ana@", "a b@acme.example", "a@b@c"] {
            assert!(!is_email(bad), "{bad}");
        }
        assert!(is_email("ana+shop@acme.example"));
    }

    #[test]
    fn someone_is_invited_once() {
        let now = at("2027-01-02T00:00:00Z");
        assert_eq!(step(None, None, now), Step::Invite);
        // Waiting on them, then not any more, whether or not Authentik
        // has cleared it away
        let open = invitation("2027-01-05T00:00:00Z", true);
        let over = invitation("2027-01-01T00:00:00Z", true);
        assert_eq!(
            step(Some(&open), Some(&was(MemberState::Invited)), now),
            Step::Wait(open.expires)
        );
        assert_eq!(
            step(Some(&over), Some(&was(MemberState::Invited)), now),
            Step::Lapsed(over.expires)
        );
        assert_eq!(step(None, Some(&was(MemberState::Invited)), now), Step::Lapsed(None));
        assert_eq!(step(None, Some(&was(MemberState::Lapsed)), now), Step::Lapsed(None));
    }

    #[test]
    fn one_that_was_made_and_not_sent_is_sent() {
        let now = at("2027-01-02T00:00:00Z");
        assert_eq!(
            step(Some(&invitation("2027-01-05T00:00:00Z", false)), None, now),
            Step::Send
        );
    }

    #[test]
    fn someone_whose_account_was_deleted_is_not_asked_back() {
        let now = at("2027-01-02T00:00:00Z");
        assert_eq!(step(None, Some(&was(MemberState::Joined)), now), Step::Gone);
        assert_eq!(step(None, Some(&was(MemberState::Gone)), now), Step::Gone);
    }

    #[test]
    fn what_an_administrator_added_to_a_group_is_left() {
        let wanted = attributes("acme", Role::Member);
        assert_eq!(corrected(&wanted, &wanted), None);
        let now = json!({ "organization": "other", "colour": "blue" });
        assert_eq!(
            corrected(&now, &wanted),
            Some(json!({ "organization": "acme", "role": "member", "colour": "blue" }))
        );
    }

    /// Authentik with nobody in it, and a mailer that gives this answer.
    async fn invite(status: u16, people: &[&str]) -> (Report, MockServer, MockServer) {
        let (auth, post) = (MockServer::start().await, MockServer::start().await);
        Mock::given(path("/api/v3/flows/instances/community-cloud-join/"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "pk": "f" })))
            .mount(&auth)
            .await;
        Mock::given(method("GET"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "pagination": { "next": 0 }, "results": [] })),
            )
            .mount(&auth)
            .await;
        Mock::given(path("/api/v3/core/groups/"))
            .and(method("POST"))
            .respond_with(ResponseTemplate::new(201).set_body_json(json!({ "pk": "g", "name": "k8s-org-acme-member" })))
            .mount(&auth)
            .await;
        Mock::given(path("/api/v3/stages/invitation/invitations/"))
            .and(method("POST"))
            .respond_with(
                ResponseTemplate::new(201).set_body_json(json!({ "pk": "one", "expires": "2027-01-09T00:00:00Z" })),
            )
            .mount(&auth)
            .await;
        Mock::given(method("PATCH"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(&auth)
            .await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(status).set_body_json(json!({ "error": "no thank you" })))
            .mount(&post)
            .await;
        let token = std::env::temp_dir().join(format!("cirrus-people-token-{}-{status}", std::process::id()));
        std::fs::write(&token, "mine").unwrap();
        let mailer = Mailer::new(&post.uri(), &token).unwrap();
        let authentik = Authentik::new(&auth.uri(), Some("https://auth.example.test"), "token").unwrap();
        let members: Vec<_> = people.iter().map(|email| member(email, Role::Member)).collect();
        let post_by = Post::new(Some(&mailer), "Acme Ltd");
        let now = at("2027-01-02T00:00:00Z");
        let report = sync(&authentik, "acme", &members, &[], true, &post_by, now)
            .await
            .unwrap();
        (report, auth, post)
    }

    async fn marked_sent(auth: &MockServer) -> usize {
        let requests = auth.received_requests().await.unwrap();
        // The group is corrected with one too
        let invitations =
            |each: &&wiremock::Request| each.method.as_str() == "PATCH" && each.url.path().contains("invitation");
        requests.iter().filter(invitations).count()
    }

    #[tokio::test]
    async fn the_mailer_is_given_the_facts_and_the_link() {
        let (report, auth, post) = invite(200, &["ana@acme.example"]).await;
        assert_eq!(report.members[0].state, MemberState::Invited);
        assert!(report.unsent.is_empty());
        assert_eq!(marked_sent(&auth).await, 1);
        let asked: Value = post.received_requests().await.unwrap()[0].body_json().unwrap();
        assert_eq!(
            asked,
            json!({
                "to": "ana@acme.example",
                "message": {
                    "kind": "invitation",
                    "organization": "Acme Ltd",
                    "role": "member",
                    "link": "https://auth.example.test/if/flow/community-cloud-join/?itoken=one",
                    "expires": "2027-01-09T00:00:00Z",
                },
            })
        );
    }

    #[tokio::test]
    async fn an_invitation_that_was_not_taken_is_said_and_not_counted_as_sent() {
        let people = ["ana@acme.example", "ben@acme.example"];
        let (report, auth, post) = invite(502, &people).await;
        assert!(report.members.iter().all(|each| each.state == MemberState::Unsent));
        assert!(report.unsent[0].contains("ana@acme.example") && report.unsent[0].contains("no thank you"));
        assert!(report.problems.is_empty());
        assert_eq!(marked_sent(&auth).await, 0);
        // One refusal says nothing about the next person
        assert_eq!(post.received_requests().await.unwrap().len(), 2);

        // With no mail server, one is enough to know
        let (report, _auth, post) = invite(503, &people).await;
        assert_eq!(report.unsent.len(), 2);
        assert_eq!(post.received_requests().await.unwrap().len(), 1);
    }

    #[test]
    fn one_that_never_went_out_is_made_again() {
        let now = at("2027-01-02T00:00:00Z");
        assert_eq!(step(None, Some(&was(MemberState::Unsent)), now), Step::Invite);
        let waiting = invitation("2027-01-05T00:00:00Z", false);
        assert_eq!(step(Some(&waiting), Some(&was(MemberState::Unsent)), now), Step::Send);
    }

    #[test]
    fn an_invitations_name_is_one_authentik_takes() {
        let name = invitation_name("acme", "ana+shop@acme.example");
        assert!(name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'), "{name}");
        assert_ne!(name, invitation_name("acme", "ana@acme.example"));
    }
}

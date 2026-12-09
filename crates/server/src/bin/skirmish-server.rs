//! Skirmish dedicated server (lobby, matchmaking, matches). Options: `skirmish-server --help`
//! and the `sim_server::host` documentation.
fn main() -> std::io::Result<()> {
    sim_server::host::main::<skirmish::Skirmish>()
}

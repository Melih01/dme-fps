//! Headless Skirmish client that plays with `skirmish::bot_input`; see `sim_server::bot`.
fn main() -> std::io::Result<()> {
    sim_server::bot::main::<skirmish::Skirmish>(skirmish::bot_input)
}

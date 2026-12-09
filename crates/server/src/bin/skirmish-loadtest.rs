//! Load test: many bot clients against one server; see `sim_server::loadtest`.
fn main() -> std::io::Result<()> {
    sim_server::loadtest::main::<skirmish::Skirmish>(skirmish::bot_input)
}
